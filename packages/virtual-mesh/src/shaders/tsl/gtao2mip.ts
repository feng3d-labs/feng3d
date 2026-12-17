/**
 * 虚拟几何 GTAO 2-Mip + LDS 着色器（TSL 单源；M2 #1061 核心冲刺 C；feng3d 原创 MIT）。
 *
 * 对齐 VM（webgpu-virtual-mesh commit 563e2b04）的 XeGTAO 2-Mip 线性深度 + LDS 共享内存双边去噪思路：
 * - 深度金字塔 pass（2 个全屏片段 pass）：把全分辨率 `depth32float` 预线性化为半分辨率
 *   `rgba8unorm` 线性视深（R=hi, G=lo，sqrt 16-bit 打包，与去噪深度同一编码）；mip1 对 mip0 做
 *   2×2 点采样（不跨深度不连续做平均，避免 halo）。
 * - AO pass（半分辨率全屏片段）：中心/法线邻域与近步（step 1–2）读 mip0，远步（step 3–4）读 mip1，
 *   **循环内不再读取全分辨率深度、也不做逐 tap 的 near/far 逆投影除法**；输出 AO + 打包视深。
 * - 去噪 pass（compute + 8×8 工作组 + workgroup 共享内存 LDS）：每线程预载 12×12 瓦片（半径 2 的
 *   halo 到共享内存，144 个 AO/深度 float），barrier 后只从共享内存做 5×5 双边加权（空间权重
 *   [1, 0.6, 0.25] 可分离 × 深度权重 `exp(-dz²×2.5)`），写回 `rgba8unorm` 目标；每个像素
 *   只做 1 次纹理写 + 约 2.25 次预载，替代旧片段 25 次纹理读。
 *
 * 回退：运行时 `scene.gtaoMode='legacy'` 仍走 `shaders/tsl/gtao.ts` 的单 mip 片段路径（保留对照）。
 * 绑定（三个全屏 pass 共用 `vmGtaoUniforms` @binding(0)，`size` 语义按 pass 配置）：
 * - depthMip0：1 = depthTexture（depthSampler）
 * - depthMip1：1 = depthMip0（sampler2D textureOnly）
 * - AO：1 = depthMip0、2 = depthMip1（均为 sampler2D textureOnly）
 * - blur（compute）：0 = vmGtaoBlurUniforms、1 = aoSrc（textureOnly）、2 = aoOut（storage rgba8unorm）
 */
import {
    abs,
    assign,
    builtin,
    clamp,
    compute,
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
    storageBuffer,
    storageTexture2D,
    texelFetch,
    textureStore,
    uint,
    uvec2,
    uvec3,
    uniform,
    var_,
    varying,
    vec2,
    vec3,
    vec4,
    vertex,
    workgroupBarrier,
} from '@feng3d/tsl';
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
import { vmGtaoBlurUniformsStruct, vmGtaoUniformsStruct } from './gtao';

export interface VmGtao2MipShaderSet
{
    readonly depthMip0Vertex: string;
    readonly depthMip0Fragment: string;
    readonly depthMip1Vertex: string;
    readonly depthMip1Fragment: string;
    readonly aoVertex: string;
    readonly aoFragment: string;
    /** LDS 共享内存 5×5 双边去噪 compute（8×8 工作组） */
    readonly blurCompute: string;
}

const GTAO_2MIP_PI = Math.PI;
/** LDS 双边去噪瓦片：8×8 工作组 + 半径 2 → 12×12 共享内存 */
const LDS_TILE_W = 12;
const LDS_TILE_H = 12;
const LDS_WORKGROUP = 8;

/** 全屏三角形顶点（prefix 区分各 pass 顶点源码，避免管线布局缓存共享顶点键冲突） */
function buildGtao2MipVertex(prefix: string)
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

/** 16-bit sqrt 空间视深打包（R=hi, G=lo；与 quality/gtao.ts packGtaoDepth 同公式） */
function packDepth16Bytes(z: any, tag: string): { g: any; b: any }
{
    const normZ = let_(
        `g2${tag}Norm`,
        sqrt(clamp(z.multiply(float(1.0 / 256.0)) as any, float(0.0), float(1.0)) as any) as any,
    ) as any;
    const q = let_(`g2${tag}Q`, floor(normZ.multiply(float(65535.0)).add(float(0.5)) as any) as any) as any;
    const hi = let_(`g2${tag}Hi`, floor(q.divide(float(256.0)) as any) as any) as any;
    const lo = let_(`g2${tag}Lo`, q.subtract(hi.multiply(float(256.0)) as any) as any) as any;

    return {
        g: let_(`g2${tag}G`, hi.divide(float(255.0)) as any) as any,
        b: let_(`g2${tag}B`, lo.divide(float(255.0)) as any) as any,
    };
}

/** 打包视深纹素（r=hi/255, g=lo/255）解包为线性视深；0 表示天空/越界 */
function unpackDepth16Texel(texel: any, tag: string): any
{
    const hi = let_(`g2${tag}Hi`, floor(texel.r.multiply(float(255.0)).add(float(0.5)) as any) as any) as any;
    const lo = let_(`g2${tag}Lo`, floor(texel.g.multiply(float(255.0)).add(float(0.5)) as any) as any) as any;
    const s = let_(
        `g2${tag}S`,
        hi.multiply(float(256.0)).add(lo as any).divide(float(65535.0)) as any,
    ) as any;

    return let_(`g2${tag}Z`, (s as any).multiply(s as any).multiply(float(256.0)) as any) as any;
}

/** depth mip0 pass：全分辨率 depth32float → 半分辨率线性视深（rgba8unorm 打包） */
function buildDepthMip0Fragment()
{
    const Uniforms = vmGtaoUniformsStruct();
    const u = Uniforms(uniform('vmGtaoUniforms', 0, 0)) as any;
    const depthTex = depthSampler(uniform('depthTexture', 0, 1));
    const uv = vec2(varying('vmGtaoUv', 0)) as any;

    return fragment('main', () =>
    {
        const targetW = let_('g2d0W', u.size.x as any) as any;
        const targetH = let_('g2d0H', u.size.y as any) as any;
        const fullW = let_('g2d0FullW', u.size.z as any) as any;
        const fullH = let_('g2d0FullH', u.size.w as any) as any;
        const px = let_('g2d0Px', uv.multiply(vec2(targetW, targetH) as any) as any) as any;
        const fullCoord = let_(
            'g2d0Fc',
            clamp(
                vec2((px.x as any).multiply((fullW as any).divide(targetW) as any) as any, (px.y as any).multiply((fullH as any).divide(targetH) as any) as any) as any,
                vec2(float(0.0), float(0.0)) as any,
                vec2((fullW as any).subtract(float(1.0)) as any, (fullH as any).subtract(float(1.0)) as any) as any,
            ) as any,
        ) as any;
        const d = let_('g2d0D', texelFetch(depthTex, ivec2(fullCoord as any) as any, 0) as any) as any;
        const near = let_('g2d0Near', u.camera.x as any) as any;
        const far = let_('g2d0Far', u.camera.y as any) as any;
        const farMinusNear = let_('g2d0Fmn', far.subtract(near) as any) as any;
        const denom = let_(
            'g2d0Den',
            max(far.subtract((d as any).multiply(farMinusNear) as any) as any, float(1e-6) as any) as any,
        ) as any;
        const z = let_(
            'g2d0Z',
            select(
                (d as any).lessThan(float(0.99999)) as any,
                near.multiply(far).divide(denom) as any,
                float(0.0) as any,
            ) as any,
        ) as any;
        const packed = packDepth16Bytes(z, 'd0');

        return_(vec4(packed.g, packed.b, float(0.0), float(1.0)) as any);
    });
}

/** depth mip1 pass：mip0 2×2 点采样（只取偶数坐标，避免跨深度边缘平均产生 halo） */
function buildDepthMip1Fragment()
{
    const Uniforms = vmGtaoUniformsStruct();
    const u = Uniforms(uniform('vmGtaoUniforms', 0, 0)) as any;
    const srcTex = sampler2D(uniform('depthMip0', 0, 1), { textureOnly: true });
    const uv = vec2(varying('vmGtaoUv', 0)) as any;

    return fragment('main', () =>
    {
        const targetW = let_('g2d1W', u.size.x as any) as any;
        const targetH = let_('g2d1H', u.size.y as any) as any;
        const srcW = let_('g2d1SrcW', u.size.z as any) as any;
        const srcH = let_('g2d1SrcH', u.size.w as any) as any;
        const px = let_('g2d1Px', uv.multiply(vec2(targetW, targetH) as any) as any) as any;
        const srcCoord = let_(
            'g2d1Sc',
            clamp(
                vec2(
                    floor(px.x as any).multiply(float(2.0)) as any,
                    floor(px.y as any).multiply(float(2.0)) as any,
                ) as any,
                vec2(float(0.0), float(0.0)) as any,
                vec2((srcW as any).subtract(float(1.0)) as any, (srcH as any).subtract(float(1.0)) as any) as any,
            ) as any,
        ) as any;
        const t = let_('g2d1T', texelFetch(srcTex, ivec2(srcCoord as any) as any, 0) as any) as any;

        return_(vec4((t as any).r, (t as any).g, float(0.0), float(1.0)) as any);
    });
}

/** AO pass（2-Mip 线性深度版本：远步读 mip1；循环内无深度逆投影除法） */
function buildAo2MipFragment()
{
    const Uniforms = vmGtaoUniformsStruct();
    const u = Uniforms(uniform('vmGtaoUniforms', 0, 0)) as any;
    const mip0Tex = sampler2D(uniform('depthMip0', 0, 1), { textureOnly: true });
    const mip1Tex = sampler2D(uniform('depthMip1', 0, 2), { textureOnly: true });
    const uv = vec2(varying('vmGtaoUv', 0)) as any;

    return fragment('main', () =>
    {
        const aoW = let_('g2aW', u.size.x as any) as any;
        const aoH = let_('g2aH', u.size.y as any) as any;
        const mip1W = let_('g2aM1W', u.size.z as any) as any;
        const mip1H = let_('g2aM1H', u.size.w as any) as any;
        const px = let_('g2aPx', uv.multiply(vec2(aoW, aoH) as any) as any) as any;
        const max0 = let_(
            'g2aMax0',
            vec2((aoW as any).subtract(float(1.0)) as any, (aoH as any).subtract(float(1.0)) as any) as any,
        ) as any;
        const max1 = let_(
            'g2aMax1',
            vec2((mip1W as any).subtract(float(1.0)) as any, (mip1H as any).subtract(float(1.0)) as any) as any,
        ) as any;
        const proj00 = let_('g2aProj00', u.camera.z as any) as any;
        const proj11 = let_('g2aProj11', u.camera.w as any) as any;
        const radiusWorld = let_('g2aRadius', u.params.x as any) as any;
        const strength = let_('g2aStrength', u.params.y as any) as any;
        const biasWorld = let_('g2aBias', u.params.z as any) as any;

        const loadMip0 = (pxExpr: any, tag: string): any =>
        {
            const c = let_(
                `g2aC0${tag}`,
                clamp(vec2(pxExpr.x as any, pxExpr.y as any) as any, vec2(float(0.0), float(0.0)) as any, max0 as any) as any,
            ) as any;
            const t = let_(`g2aT0${tag}`, texelFetch(mip0Tex, ivec2(c as any) as any, 0) as any) as any;

            return unpackDepth16Texel(t, `m0_${tag}`);
        };
        const loadMip1 = (pxExpr: any, tag: string): any =>
        {
            const c = let_(
                `g2aC1${tag}`,
                clamp(
                    vec2(
                        floor((pxExpr.x as any).multiply(float(0.5)) as any) as any,
                        floor((pxExpr.y as any).multiply(float(0.5)) as any) as any,
                    ) as any,
                    vec2(float(0.0), float(0.0)) as any,
                    max1 as any,
                ) as any,
            ) as any;
            const t = let_(`g2aT1${tag}`, texelFetch(mip1Tex, ivec2(c as any) as any, 0) as any) as any;

            return unpackDepth16Texel(t, `m1_${tag}`);
        };

        const viewPos = (pxExpr: any, z: any, tag: string): any =>
        {
            const ndcX = let_(
                `g2aNdcX${tag}`,
                (pxExpr.x as any).divide(aoW).multiply(float(2.0)).subtract(float(1.0)) as any,
            ) as any;
            const ndcY = let_(
                `g2aNdcY${tag}`,
                float(1.0).subtract((pxExpr.y as any).divide(aoH).multiply(float(2.0)) as any) as any,
            ) as any;

            return let_(
                `g2aP${tag}`,
                vec3(
                    ndcX.multiply(z).divide(proj00) as any,
                    ndcY.multiply(z).divide(proj11) as any,
                    (z as any).negate() as any,
                ) as any,
            ) as any;
        };

        const z0 = loadMip0(px, '0') as any;
        const isSky = (z0 as any).lessThanOrEqual(float(0.0)) as any;
        const radiusZero = (radiusWorld as any).lessThanOrEqual(float(0.0)) as any;

        if_((isSky as any).or(radiusZero as any) as any, () =>
        {
            return_(vec4(float(1.0), float(0.0), float(0.0), float(1.0)) as any);
        });

        const p0 = viewPos(px, z0, '0') as any;
        const pxL = let_('g2aPxL', vec2((px.x as any).subtract(float(1.0)) as any, px.y as any) as any) as any;
        const pxR = let_('g2aPxR', vec2((px.x as any).add(float(1.0)) as any, px.y as any) as any) as any;
        const pxU = let_('g2aPxU', vec2(px.x as any, (px.y as any).subtract(float(1.0)) as any) as any) as any;
        const pxD = let_('g2aPxD', vec2(px.x as any, (px.y as any).add(float(1.0)) as any) as any) as any;
        const zL = loadMip0(pxL, 'L') as any;
        const zR = loadMip0(pxR, 'R') as any;
        const zU = loadMip0(pxU, 'U') as any;
        const zD = loadMip0(pxD, 'D') as any;
        const zLe = let_('g2aZLe', select((zL as any).greaterThan(float(0.0)) as any, zL, z0) as any) as any;
        const zRe = let_('g2aZRe', select((zR as any).greaterThan(float(0.0)) as any, zR, z0) as any) as any;
        const zUe = let_('g2aZUe', select((zU as any).greaterThan(float(0.0)) as any, zU, z0) as any) as any;
        const zDe = let_('g2aZDe', select((zD as any).greaterThan(float(0.0)) as any, zD, z0) as any) as any;
        const useL = let_(
            'g2aUseL',
            abs((zLe as any).subtract(z0) as any).lessThan(abs((zRe as any).subtract(z0) as any) as any) as any,
        ) as any;
        const useU = let_(
            'g2aUseU',
            abs((zUe as any).subtract(z0) as any).lessThan(abs((zDe as any).subtract(z0) as any) as any) as any,
        ) as any;
        const pL = viewPos(pxL, zLe, 'L') as any;
        const pR = viewPos(pxR, zRe, 'R') as any;
        const pU = viewPos(pxU, zUe, 'U') as any;
        const pD = viewPos(pxD, zDe, 'D') as any;
        const dPx = let_('g2aDPx', select(useL as any, (p0 as any).subtract(pL) as any, (pR as any).subtract(p0) as any) as any) as any;
        const dPy = let_('g2aDPy', select(useU as any, (p0 as any).subtract(pU) as any, (pD as any).subtract(p0) as any) as any) as any;
        const nRaw = let_('g2aNRaw', cross(dPy as any, dPx as any) as any) as any;
        const nLenSq = let_('g2aNLenSq', dot(nRaw as any, nRaw as any) as any) as any;
        const nUnit = let_('g2aNUnit', normalize(nRaw as any) as any) as any;
        const nFlip = let_('g2aNFlip', (dot(nUnit as any, p0 as any) as any).greaterThan(float(0.0)) as any) as any;
        const nFacing = let_('g2aNFacing', select(nFlip as any, (nUnit as any).negate() as any, nUnit) as any) as any;
        const nFallback = let_('g2aNFallback', normalize((p0 as any).negate() as any) as any) as any;
        const N = let_('g2aN', select((nLenSq as any).greaterThan(float(1e-10)) as any, nFacing, nFallback) as any) as any;

        const aoProjScale = let_('g2aAoProj', aoH.multiply(float(0.5)).multiply(proj11) as any) as any;
        const radiusRaw = let_(
            'g2aRadRaw',
            radiusWorld.multiply(aoProjScale).divide(max(z0 as any, float(1e-4) as any) as any) as any,
        ) as any;
        const radiusPx = let_(
            'g2aRadPx',
            clamp(radiusRaw as any, float(1.5) as any, max(float(1.5) as any, aoH.multiply(float(0.12)) as any) as any) as any,
        ) as any;

        const radius2 = let_('g2aR2', radiusWorld.multiply(radiusWorld) as any) as any;
        const maxR2 = let_('g2aMaxR2', radius2.multiply(float(VM_GTAO_MAX_DISTANCE_SCALE * VM_GTAO_MAX_DISTANCE_SCALE)) as any) as any;
        const invFalloffR2 = let_(
            'g2aInvFallR2',
            float(1.0).divide(radius2.multiply(float(VM_GTAO_FALLOFF_SCALE * VM_GTAO_FALLOFF_SCALE)) as any) as any,
        ) as any;
        const bias2 = let_('g2aBias2', max(biasWorld.multiply(biasWorld) as any, float(1e-10) as any) as any) as any;

        // 像素级抖动 + 3 组对向 60° 方向
        const jitter = let_(
            'g2aJitter',
            fract(
                float(52.9829189).multiply(
                    fract(dot(px as any, vec2(float(0.06711056), float(0.00583715)) as any) as any) as any,
                ) as any,
            ) as any,
        ) as any;
        const baseAngle = let_('g2aBaseAngle', jitter.multiply(float(GTAO_2MIP_PI)) as any) as any;
        const occSum = var_('g2aOccSum', float(0.0) as any) as any;

        for (let slice = 0; slice < VM_GTAO_SLICE_COUNT; slice++)
        {
            const angle = let_(`g2aAng${slice}`, baseAngle.add(float((slice * GTAO_2MIP_PI) / 3)) as any) as any;
            const dir = let_(
                `g2aDir${slice}`,
                vec2(cos(angle) as any, sin(angle) as any).multiply(radiusPx as any) as any,
            ) as any;
            const maxP = var_(`g2aMaxP${slice}`, float(0.0) as any) as any;
            const maxN = var_(`g2aMaxN${slice}`, float(0.0) as any) as any;

            for (let si = 1; si <= VM_GTAO_STEPS; si++)
            {
                const stepFrac = let_(
                    `g2aT${slice}_${si}`,
                    float((si - 0.35) * 0.25).add(jitter.multiply(float(0.45 * 0.25)) as any) as any,
                ) as any;
                const s2 = let_(`g2aS${slice}_${si}`, stepFrac.multiply(stepFrac) as any) as any;
                // 近步 1–2 命中 L2 热的 mip0，远步 3–4 命中 1/4 面积 mip1（对齐 VM 2-Mip 步进划分）
                const useMip1 = si >= 3;

                for (let signIdx = 0; signIdx < 2; signIdx++)
                {
                    const sign = signIdx === 0 ? 1 : -1;
                    const tag = `${slice}_${si}_${signIdx}`;
                    const samplePx = let_(
                        `g2aQ${tag}`,
                        (px as any).add(dir.multiply(s2.multiply(float(sign)) as any) as any) as any,
                    ) as any;
                    const inBounds = useMip1
                        ? (samplePx.x as any).greaterThanOrEqual(float(0.0))
                            .and((samplePx.x as any).lessThan((mip1W as any).multiply(float(2.0)) as any))
                            .and((samplePx.y as any).greaterThanOrEqual(float(0.0)))
                            .and((samplePx.y as any).lessThan((mip1H as any).multiply(float(2.0)) as any)) as any
                        : (samplePx.x as any).greaterThanOrEqual(float(0.0))
                            .and((samplePx.x as any).lessThan(aoW as any))
                            .and((samplePx.y as any).greaterThanOrEqual(float(0.0)))
                            .and((samplePx.y as any).lessThan(aoH as any)) as any;
                    const zS = useMip1 ? loadMip1(samplePx, tag) : loadMip0(samplePx, tag);
                    const pS = viewPos(samplePx, zS, tag) as any;
                    const diff = let_(`g2aDiff${tag}`, (pS as any).subtract(p0) as any) as any;
                    const d2 = let_(`g2aD2${tag}`, dot(diff as any, diff as any) as any) as any;
                    const nd = let_(`g2aNd${tag}`, dot(diff as any, N as any) as any) as any;
                    const ok = (inBounds as any)
                        .and((zS as any).greaterThan(float(0.0)) as any)
                        .and((d2 as any).greaterThan(bias2 as any) as any)
                        .and((d2 as any).lessThan(maxR2 as any) as any)
                        .and((nd as any).greaterThan(float(0.0)) as any) as any;
                    const sinH = let_(
                        `g2aSin${tag}`,
                        (nd as any).divide(sqrt(max(d2 as any, float(1e-12) as any) as any) as any) as any,
                    ) as any;
                    const fall = let_(
                        `g2aFall${tag}`,
                        clamp(
                            float(1.0).subtract((d2 as any).multiply(invFalloffR2) as any) as any,
                            float(0.0),
                            float(1.0),
                        ) as any,
                    ) as any;
                    const contrib = let_(
                        `g2aC${tag}`,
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

        const invDirs = let_('g2aInvDirs', float(1.0 / VM_GTAO_DIRECTION_COUNT) as any) as any;
        const rawAo = let_(
            'g2aRawAo',
            clamp(
                float(1.0).subtract((occSum as any).multiply(invDirs as any).multiply(strength as any) as any) as any,
                float(VM_GTAO_MIN_AO),
                float(1.0),
            ) as any,
        ) as any;
        const sqrtRaw = let_('g2aSqrtRaw', sqrt(rawAo as any) as any) as any;
        const shapeMix = let_(
            'g2aShapeMix',
            sqrtRaw.multiply(float(1.0 - VM_GTAO_CONTRAST_MIX) as any)
                .add((rawAo as any).multiply(float(VM_GTAO_CONTRAST_MIX)) as any) as any,
        ) as any;
        const ao = let_('g2aAo', (rawAo as any).multiply(shapeMix as any) as any) as any;
        const packed = packDepth16Bytes(z0, 'ao');

        return_(vec4(ao as any, packed.g, packed.b, float(1.0)) as any);
    });
}

/** LDS 共享内存 5×5 双边去噪 compute（8×8 工作组；12×12 瓦片预载） */
function buildBlurLdsCompute(): string
{
    const BlurUniforms = vmGtaoBlurUniformsStruct();
    const u = BlurUniforms(uniform('vmGtaoBlurUniforms', 0, 0)) as any;
    const aoSrc = sampler2D(uniform('aoSrc', 0, 1), { textureOnly: true });
    const aoOut = storageTexture2D(uniform('aoOut', 0, 2), 'rgba8unorm');
    const grid = uvec3(builtin('global_invocation_id'));
    const lid = uvec3(builtin('local_invocation_id'));
    const wid = uvec3(builtin('workgroup_id'));
    // 工作组共享内存（LDS 等价）：12×12 瓦片的 AO 与解包视深
    const smAo = storageBuffer('g2LdsAo', { elementType: float, addressSpace: 'workgroup', length: LDS_TILE_W * LDS_TILE_H });
    const smZ = storageBuffer('g2LdsZ', { elementType: float, addressSpace: 'workgroup', length: LDS_TILE_W * LDS_TILE_H });

    return compute('main', [LDS_WORKGROUP, LDS_WORKGROUP], () =>
    {
        const aoWu = let_('g2bAoWu', uint(u.size.x as any) as any) as any;
        const aoHu = let_('g2bAoHu', uint(u.size.y as any) as any) as any;
        const maxXu = let_('g2bMaxXu', aoWu.subtract(uint(1)) as any) as any;
        const maxYu = let_('g2bMaxYu', aoHu.subtract(uint(1)) as any) as any;
        const baseXu = let_('g2bBaseXu', (wid.x as any).multiply(uint(LDS_WORKGROUP)) as any) as any;
        const baseYu = let_('g2bBaseYu', (wid.y as any).multiply(uint(LDS_WORKGROUP)) as any) as any;

        const clampU = (v: any, maxV: any): any => select((v as any).greaterThan(maxV as any) as any, maxV, v);

        // 预载 12×12 瓦片：64 线程 × 3 轮（slot0 0..63 / slot1 64..127 / slot2 128..143）
        for (let round = 0; round < 3; round++)
        {
            const slot0 = let_(
                `g2bSlot${round}`,
                (lid.y as any).multiply(uint(LDS_WORKGROUP)).add(lid.x as any).add(uint(round * 64)) as any,
            ) as any;
            if_(slot0.lessThan(uint(LDS_TILE_W * LDS_TILE_H)) as any, () =>
            {
                const tx = let_(`g2bTx${round}`, (slot0 as any).modulo(uint(LDS_TILE_W)) as any) as any;
                const ty = let_(`g2bTy${round}`, (slot0 as any).divide(uint(LDS_TILE_W)) as any) as any;
                // global = clamp(base + tile - radius(2), 0, aoSize-1)；u32 下溢用 select 饱和
                const two = let_(`g2bTwo${round}`, uint(2) as any) as any;
                const gxHi = let_(`g2bGxHi${round}`, (tx as any).greaterThan(uint(1)) as any) as any;
                const gx = let_(
                    `g2bGx${round}`,
                    select(
                        gxHi as any,
                        (baseXu as any).add((tx as any).subtract(two as any) as any) as any,
                        select(
                            (baseXu as any).lessThan((two as any).subtract(tx as any) as any) as any,
                            uint(0),
                            (baseXu as any).subtract((two as any).subtract(tx as any) as any) as any,
                        ) as any,
                    ) as any,
                ) as any;
                const gyHi = let_(`g2bGyHi${round}`, (ty as any).greaterThan(uint(1)) as any) as any;
                const gy = let_(
                    `g2bGy${round}`,
                    select(
                        gyHi as any,
                        (baseYu as any).add((ty as any).subtract(two as any) as any) as any,
                        select(
                            (baseYu as any).lessThan((two as any).subtract(ty as any) as any) as any,
                            uint(0),
                            (baseYu as any).subtract((two as any).subtract(ty as any) as any) as any,
                        ) as any,
                    ) as any,
                ) as any;
                const cx = let_(`g2bCx${round}`, clampU(gx as any, maxXu as any) as any) as any;
                const cy = let_(`g2bCy${round}`, clampU(gy as any, maxYu as any) as any) as any;
                const t = let_(
                    `g2bT${round}`,
                    texelFetch(aoSrc, uvec2(cx as any, cy as any) as any, 0) as any,
                ) as any;
                const z = unpackDepth16Texel(t, `lds${round}`);

                assign(smAo.index(slot0) as never, (t as any).r as any);
                assign(smZ.index(slot0) as never, z as any);
            });
        }
        workgroupBarrier();

        if_(
            (grid.x as any).greaterThan((aoWu as any).subtract(uint(1)) as any)
                .or((grid.y as any).greaterThan((aoHu as any).subtract(uint(1)) as any)) as any,
            () => { return_(); },
        );

        const centerIdx = let_(
            'g2bCenter',
            ((lid.y as any).add(uint(2)) as any).multiply(uint(LDS_TILE_W)).add((lid.x as any).add(uint(2)) as any) as any,
        ) as any;
        const z0 = let_('g2bZ0', smZ.index(centerIdx) as any) as any;

        if_((z0 as any).lessThanOrEqual(float(0.0)) as any, () =>
        {
            textureStore(aoOut, uvec2(grid.x as any, grid.y as any) as any, vec4(float(1.0), float(0.0), float(0.0), float(1.0)) as any);
            return_();
        });

        const invScaleZ = let_(
            'g2bInvZ',
            float(1.0).divide(max((z0 as any).multiply(float(VM_GTAO_BLUR_DEPTH_SENSITIVITY)) as any, float(0.25) as any) as any) as any,
        ) as any;
        const accAo = var_('g2bAccAo', float(0.0) as any) as any;
        const accW = var_('g2bAccW', float(0.0) as any) as any;

        for (let dy = -2; dy <= 2; dy++)
        {
            for (let dx = -2; dx <= 2; dx++)
            {
                const delta = dy * LDS_TILE_W + dx;
                const idx = delta >= 0
                    ? (centerIdx as any).add(uint(delta)) as any
                    : (centerIdx as any).subtract(uint(-delta)) as any;
                const spatial = VM_GTAO_BLUR_WEIGHTS_1D[Math.abs(dx)] * VM_GTAO_BLUR_WEIGHTS_1D[Math.abs(dy)];
                const zt = let_(`g2bZt${dx + 2}_${dy + 2}`, smZ.index(idx) as any) as any;
                const aoT = let_(`g2bAoT${dx + 2}_${dy + 2}`, smAo.index(idx) as any) as any;
                const dz = let_(
                    `g2bDz${dx + 2}_${dy + 2}`,
                    (zt as any).subtract(z0 as any).multiply(invScaleZ as any) as any,
                ) as any;
                const depthW = let_(
                    `g2bDw${dx + 2}_${dy + 2}`,
                    exp((dz as any).multiply(dz as any).multiply(float(-VM_GTAO_BLUR_DEPTH_SIGMA)) as any) as any,
                ) as any;
                const w = let_(
                    `g2bW${dx + 2}_${dy + 2}`,
                    (depthW as any).multiply(float(spatial)) as any,
                ) as any;

                accAo.assign((accAo as any).add((aoT as any).multiply(w as any) as any) as any);
                accW.assign((accW as any).add(w as any) as any);
            }
        }
        const blurred = let_(
            'g2bBlurred',
            clamp(
                (accAo as any).divide(max(accW as any, float(1e-4) as any) as any) as any,
                float(0.0),
                float(1.0),
            ) as any,
        ) as any;
        const packed = packDepth16Bytes(z0, 'blur');

        textureStore(
            aoOut,
            uvec2(grid.x as any, grid.y as any) as any,
            vec4(blurred as any, packed.g, packed.b, float(1.0)) as any,
        );
    }).toWGSL();
}

/** 构建 GTAO 2-Mip + LDS 着色器集合（全部 TSL 单源生成 WGSL；缓存由调用方负责） */
export function buildVmGtao2MipShaders(): VmGtao2MipShaderSet
{
    const depthMip0Vertex = buildGtao2MipVertex('g2d0');
    const depthMip1Vertex = buildGtao2MipVertex('g2d1');
    const aoVertex = buildGtao2MipVertex('g2ao');

    return {
        depthMip0Vertex: depthMip0Vertex.toWGSL(),
        depthMip0Fragment: buildDepthMip0Fragment().toWGSL(depthMip0Vertex),
        depthMip1Vertex: depthMip1Vertex.toWGSL(),
        depthMip1Fragment: buildDepthMip1Fragment().toWGSL(depthMip1Vertex),
        aoVertex: aoVertex.toWGSL(),
        aoFragment: buildAo2MipFragment().toWGSL(aoVertex),
        blurCompute: buildBlurLdsCompute(),
    };
}

// 供单测/文档引用的常量（避免未使用导出告警）
export const VM_GTAO_LDS_TILE = LDS_TILE_W;
export const VM_GTAO_LDS_WORKGROUP = LDS_WORKGROUP;
