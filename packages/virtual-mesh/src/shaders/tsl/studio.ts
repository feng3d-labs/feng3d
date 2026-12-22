/**
 * 虚拟几何 Studio PBR 对比着色 + 屏幕空间天空（TSL 单源；feng3d 原创 MIT）。
 *
 * 严格对齐 webgpu-virtual-mesh（VM）单资产默认管线（2026-12-18 采集自线上
 * `assets/index-BmSHYBL8.js`，sha256 `bef76f54…`；详见 docs/virtual-mesh-same-asset.md）：
 * - 程序化 Studio PBR（`shadeStudioPbr`）：资产 AABB 高度分层 + cavity 调色（黑曜石裂隙/火山玄武岩/
 *   暖砂岩/镀金青铜）、cavity 驱动粗糙度 + 屏幕导数方差、脊线金属度、3 点预归一化棚拍光
 *   （GGX NDF + Smith-Schlick 几何项 + Schlick 菲涅尔）、半球环境光 + cavity 边缘光；
 * - 输出：`pow(acesFilm(color * 1.15), 1/2.2)` 直接写入非 sRGB 画布（无 HDR/后处理/曝光参数）；
 * - 天空：全屏三角形屏幕空间渐变（`fs_sky`），在网格之后以 `depthCompare: less-equal`、不写深度绘制；
 * - 无贴图 / 无阴影贴图 / 无 GTAO / 无 IBL cubemap / 无 MSAA-FXAA（与 VM 单资产路径一致）。
 *
 * 着色器为 TSL 单源生成 WGSL；常量集中在下方导出对象，供测试与对比报告核对来源。
 */
import {
    builtin,
    clamp,
    dFdx,
    dFdy,
    dot,
    exp,
    float,
    fragment,
    gl_Position,
    length,
    let_,
    max,
    mix,
    normalize,
    pow,
    return_,
    select,
    sin,
    smoothstep,
    sqrt,
    uint,
    uniform,
    varying,
    vec2,
    vec3,
    vec4,
    vertex,
} from '@feng3d/tsl';
import { vmRenderUniformsStruct, type VmRenderShaderSet } from './material';
import { buildVmPbrVertexMain } from './pbr';

/** VM Studio PBR 材质/光照/色调映射常量（与 VM 线上 `shadeStudioPbr` 逐值一致）。 */
export const VM_STUDIO_PBR_CONSTANTS = {
    /** 调色板：黑曜石裂隙 / 火山玄武岩 / 暖砂岩 / 镀金青铜 */
    albedo: {
        obsidianCrevice: [0.024, 0.028, 0.038],
        volcanicBasalt: [0.095, 0.105, 0.125],
        warmSandstone: [0.34, 0.25, 0.17],
        gildedBronze: [0.72, 0.54, 0.30],
    },
    /** cavity 幂次与分层/脊线阈值 */
    cavityPower: 1.35,
    creviceSmooth: [0.12, 0.58],
    sandstoneNormYSmooth: [0.38, 0.88],
    sandstoneNormYWeight: 0.42,
    sandstoneStrataWeight: 0.16,
    sandstoneCavitySmooth: [0.20, 0.72],
    ridgeSmooth: [0.66, 0.94],
    ridgeBronzeWeight: 0.58,
    /** 粗糙度：基准 0.62 - 0.36*smoothstep(0.40,0.92,cavity)，限定 [0.18,0.78]；屏幕导数方差权重 0.28，限定 [0,0.32] */
    baseRoughness: 0.62,
    roughnessCavityDrop: 0.36,
    roughnessCavitySmooth: [0.40, 0.92],
    roughnessBaseRange: [0.18, 0.78],
    derivativeVarianceWeight: 0.28,
    derivativeVarianceMax: 0.32,
    roughnessRange: [0.04, 0.92],
    ridgeMetallicWeight: 0.48,
    dielectricF0: 0.045,
    invPi: 0.318309886,
    /** 3 点棚拍光（预归一化方向 + 线性颜色强度） */
    lights: [
        { direction: [0.74342767, 0.56259391, 0.36166751], color: [3.35, 2.72, 2.02] },
        { direction: [-0.78074206, 0.36034249, -0.51048520], color: [0.52, 0.88, 1.48] },
        { direction: [-0.18050613, -0.62174333, 0.76213700], color: [0.48, 0.32, 0.24] },
    ],
    /** 半球环境光（地面 / 天空） */
    hemiGround: [0.035, 0.042, 0.058],
    hemiSky: [0.14, 0.22, 0.36],
    /** cavity AO：mix(0.14, 1.0, cavPow)，直接光遮挡 mix(0.32, 1.0, ao) */
    aoMin: 0.14,
    directAoMin: 0.32,
    /** 边缘光：pow(1-NdotV, 3.2) * smoothstep(0.18, 0.92, cavity) * 0.65 * rimColor */
    rimPower: 3.2,
    rimCavitySmooth: [0.18, 0.92],
    rimStrength: 0.65,
    rimColor: [0.38, 0.72, 1.05],
    /** ACES 拟合 + 曝光 1.15 + gamma 2.2（输出直接写入 bgra8unorm 画布） */
    exposure: 1.15,
    gamma: 2.2,
    aces: { a: 2.51, b: 0.03, c: 2.43, d: 0.59, e: 0.14 },
    /** VM 单资产渲染 pass 清屏色（{r:0.02, g:0.025, b:0.038, a:0}） */
    clearColor: [0.02, 0.025, 0.038, 0.0],
} as const;

/** VM 单资产屏幕空间天空常量（与线上 `fs_sky` 逐值一致）。 */
export const VM_STUDIO_SKY_CONSTANTS = {
    center: [0.48, 0.45],
    radialScale: [1.25, 1.0],
    topColor: [0.015, 0.022, 0.038],
    midColor: [0.068, 0.088, 0.132],
    warmHorizon: [0.085, 0.058, 0.042],
    bottomColor: [0.012, 0.015, 0.022],
    haloInner: 0.04,
    haloOuter: 0.88,
    horizonY: 0.56,
    horizonFreq: 4.5,
    rimWarmInner: 0.15,
    rimWarmOuter: 0.95,
    rimWarmWeight: 0.55,
} as const;

/**
 * 构建 Studio PBR 网格着色器（顶点复用 PBR 簇路径的顶点拉取/解码；片元输出已 gamma 编码的最终色）。
 * 绑定与 `shadeBindings` 一致：`vmRenderUniforms` + 5 个几何 storage buffer（无贴图/阴影/环境 uniform）。
 */
export function buildVmStudioShaders(): VmRenderShaderSet
{
    const C = VM_STUDIO_PBR_CONSTANTS;
    const vertexShader = vertex('main', buildVmPbrVertexMain('cluster'));
    const RenderUniforms = vmRenderUniformsStruct();
    const u = RenderUniforms(uniform('vmRenderUniforms', 0, 0)) as any;
    const vWorldPos = vec3(varying('vmWorldPos', 0));
    const vWorldNormal = vec3(varying('vmWorldNormal', 1));
    const vDebug = vec4(varying('vmDebug', 2));

    const v3 = (c: readonly [number, number, number]) => vec3(float(c[0]), float(c[1]), float(c[2]));

    const fragmentShader = fragment('main', () =>
    {
        const N = let_('studioN', normalize(vWorldNormal) as any) as any;
        const V = let_('studioV', normalize(u.camPos.xyz.subtract(vWorldPos) as any) as any) as any;

        // ---- 高度分层与 cavity ----
        const normY = let_(
            'studioNormY',
            clamp(
                vWorldPos.y.subtract(u.aabbMin.y).divide(max(u.aabbExtent.y, float(0.01))) as any,
                float(0.0),
                float(1.0),
            ) as any,
        ) as any;
        const strataInner = let_(
            'studioStrataInner',
            sin(
                vWorldPos.x.multiply(float(2.6)).add(vWorldPos.z.multiply(float(2.6))) as any,
            ) as any,
        ) as any;
        const strataWave = let_(
            'studioStrataWave',
            sin(
                vWorldPos.y.multiply(float(16.0)).add(strataInner.multiply(float(1.8))) as any,
            ) as any,
        ) as any;
        const strataBand = let_('studioStrataBand', float(0.5).add(float(0.5).multiply(strataWave))) as any;
        const cavity = let_('studioCavity', vDebug.z) as any;
        const cavClamped = let_('studioCavityClamped', clamp(cavity, float(0.0), float(1.0))) as any;
        const cavPow = let_('studioCavityPow', pow(cavClamped, float(C.cavityPower)) as any) as any;

        const obsidian = v3(C.albedo.obsidianCrevice);
        const basalt = v3(C.albedo.volcanicBasalt);
        const sandstone = v3(C.albedo.warmSandstone);
        const bronze = v3(C.albedo.gildedBronze);

        let albedo = let_(
            'studioAlbedo0',
            mix(obsidian, basalt, smoothstep(C.creviceSmooth[0], C.creviceSmooth[1], cavPow)) as any,
        ) as any;
        const sandstoneMask = let_(
            'studioSandstoneMask',
            smoothstep(C.sandstoneNormYSmooth[0], C.sandstoneNormYSmooth[1], normY)
                .multiply(float(C.sandstoneNormYWeight))
                .add(strataBand.multiply(float(C.sandstoneStrataWeight)))
                .multiply(smoothstep(C.sandstoneCavitySmooth[0], C.sandstoneCavitySmooth[1], cavPow)) as any,
        ) as any;
        albedo = let_('studioAlbedo1', mix(albedo, sandstone, sandstoneMask) as any) as any;
        const ridgeMask = let_('studioRidgeMask', smoothstep(C.ridgeSmooth[0], C.ridgeSmooth[1], cavity) as any) as any;
        albedo = let_(
            'studioAlbedo',
            mix(albedo, bronze, ridgeMask.multiply(float(C.ridgeBronzeWeight)) as any) as any,
        ) as any;

        // ---- 粗糙度（cavity 基准 + 屏幕导数方差）与金属度 ----
        const baseRoughness = let_(
            'studioBaseRoughness',
            clamp(
                float(C.baseRoughness).subtract(
                    float(C.roughnessCavityDrop).multiply(
                        smoothstep(C.roughnessCavitySmooth[0], C.roughnessCavitySmooth[1], cavity) as any,
                    ),
                ),
                float(C.roughnessBaseRange[0]),
                float(C.roughnessBaseRange[1]),
            ) as any,
        ) as any;
        const dndu = let_('studioDndu', dFdx(N) as any) as any;
        const dndv = let_('studioDndv', dFdy(N) as any) as any;
        const variance = let_(
            'studioVariance',
            clamp(
                float(C.derivativeVarianceWeight).multiply(
                    dot(dndu, dndu).add(dot(dndv, dndv)) as any,
                ),
                float(0.0),
                float(C.derivativeVarianceMax),
            ) as any,
        ) as any;
        const roughness = let_(
            'studioRoughness',
            sqrt(
                clamp(
                    baseRoughness.multiply(baseRoughness).add(variance) as any,
                    float(C.roughnessRange[0]),
                    float(C.roughnessRange[1]),
                ) as any,
            ) as any,
        ) as any;
        const metallic = let_('studioMetallic', ridgeMask.multiply(float(C.ridgeMetallicWeight))) as any;
        const F0 = let_(
            'studioF0',
            mix(vec3(float(C.dielectricF0), float(C.dielectricF0), float(C.dielectricF0)), albedo, metallic) as any,
        ) as any;
        const oneMinusF0 = let_(
            'studioOneMinusF0',
            vec3(float(1.0), float(1.0), float(1.0)).subtract(F0) as any,
        ) as any;
        const diffColor = let_(
            'studioDiffColor',
            albedo.multiply(float(1.0).subtract(metallic).multiply(float(C.invPi))) as any,
        ) as any;

        const NdotV = let_('studioNdotV', max(dot(N, V) as any, float(0.001)) as any) as any;
        const alpha = let_('studioAlpha', roughness.multiply(roughness) as any) as any;
        const a2 = let_('studioA2', alpha.multiply(alpha) as any) as any;
        const a2OverPi = let_('studioA2OverPi', a2.multiply(float(C.invPi)) as any) as any;
        const a2Minus1 = let_('studioA2Minus1', a2.subtract(float(1.0)) as any) as any;
        const rPlus1 = let_('studioRPlus1', roughness.add(float(1.0)) as any) as any;
        const k = let_('studioK', rPlus1.multiply(rPlus1).multiply(float(0.125)) as any) as any;
        const oneMinusK = let_('studioOneMinusK', float(1.0).subtract(k) as any) as any;
        const quarterInvDenomV = let_(
            'studioQuarterInvDenomV',
            float(0.25).divide(NdotV.multiply(oneMinusK).add(k) as any) as any,
        ) as any;

        // ---- 单个棚拍光项（GGX NDF + Smith-Schlick + Schlick Fresnel；NdotL<=0 时返回 0） ----
        const evalStudioLight = (tag: string, L: any, lightCol: any): any =>
        {
            const nDotL = let_(`studioNdotL${tag}`, dot(N, L) as any) as any;
            const H = let_(`studioH${tag}`, normalize(V.add(L)) as any) as any;
            const nDotH = let_(`studioNdotH${tag}`, max(dot(N, H) as any, float(0.0)) as any) as any;
            const vDotH = let_(`studioVdotH${tag}`, max(dot(V, H) as any, float(0.0)) as any) as any;
            const denomD = let_(
                `studioDenomD${tag}`,
                nDotH.multiply(nDotH).multiply(a2Minus1).add(float(1.0)) as any,
            ) as any;
            const D = let_(
                `studioD${tag}`,
                a2OverPi.divide(denomD.multiply(denomD).add(float(3.1830989e-6)) as any) as any,
            ) as any;
            const vis = let_(
                `studioVis${tag}`,
                quarterInvDenomV.divide(nDotL.multiply(oneMinusK).add(k) as any) as any,
            ) as any;
            const f1 = let_(`studioF1${tag}`, float(1.0).subtract(vDotH) as any) as any;
            const f2 = let_(`studioF2${tag}`, f1.multiply(f1) as any) as any;
            // 与 VM 保持同一结合顺序：F = F0 + (1-F0) * (f2*f2*f1)；raw = (kD*diff+spec) * (lightCol*NdotL)
            const fresnelFactor = let_(
                `studioFresnelFactor${tag}`,
                f2.multiply(f2).multiply(f1) as any,
            ) as any;
            const F = let_(
                `studioF${tag}`,
                F0.add(oneMinusF0.multiply(fresnelFactor) as any) as any,
            ) as any;
            const spec = let_(`studioSpec${tag}`, D.multiply(vis).multiply(F) as any) as any;
            const kD = let_(`studioKD${tag}`, vec3(float(1.0), float(1.0), float(1.0)).subtract(F) as any) as any;
            const lightTerm = let_(`studioLightTerm${tag}`, lightCol.multiply(nDotL) as any) as any;
            const raw = let_(
                `studioLightRaw${tag}`,
                kD.multiply(diffColor).add(spec).multiply(lightTerm) as any,
            ) as any;

            return let_(
                `studioLight${tag}`,
                select(
                    nDotL.greaterThan(float(0.0)),
                    raw,
                    vec3(float(0.0), float(0.0), float(0.0)),
                ) as any,
            ) as any;
        };

        const L1 = v3(C.lights[0].direction);
        const C1 = v3(C.lights[0].color);
        const L2 = v3(C.lights[1].direction);
        const C2 = v3(C.lights[1].color);
        const L3 = v3(C.lights[2].direction);
        const C3 = v3(C.lights[2].color);
        const lo = let_(
            'studioLo',
            evalStudioLight('1', L1, C1)
                .add(evalStudioLight('2', L2, C2))
                .add(evalStudioLight('3', L3, C3)) as any,
        ) as any;

        // ---- 半球环境光 + cavity AO + 边缘光 ----
        const skyMix = let_('studioSkyMix', float(0.5).add(float(0.5).multiply(N.y))) as any;
        const hemiCol = let_(
            'studioHemiCol',
            mix(v3(C.hemiGround), v3(C.hemiSky), skyMix) as any,
        ) as any;
        const ao = let_('studioAo', mix(float(C.aoMin), float(1.0), cavPow) as any) as any;
        const oneMinusNdotV = let_('studioOneMinusNdotV', float(1.0).subtract(NdotV) as any) as any;
        const rim = let_(
            'studioRim',
            pow(oneMinusNdotV, float(C.rimPower))
                .multiply(smoothstep(C.rimCavitySmooth[0], C.rimCavitySmooth[1], cavity))
                .multiply(float(C.rimStrength)) as any,
        ) as any;
        const rimColor = v3(C.rimColor);
        const color = let_(
            'studioColor',
            lo.multiply(mix(float(C.directAoMin), float(1.0), ao) as any)
                .add(albedo.multiply(hemiCol).multiply(ao) as any)
                .add(rimColor.multiply(rim) as any) as any,
        ) as any;

        // ---- ACES 拟合（曝光 1.15 预乘）+ gamma 2.2 编码（与 VM 一致直接写入画布） ----
        const x = let_('studioExposed', color.multiply(float(C.exposure)) as any) as any;
        const acesNum = let_(
            'studioAcesNum',
            x.multiply(x.multiply(float(C.aces.a)).add(float(C.aces.b))) as any,
        ) as any;
        const acesDen = let_(
            'studioAcesDen',
            x.multiply(x.multiply(float(C.aces.c)).add(float(C.aces.d))).add(float(C.aces.e)) as any,
        ) as any;
        const aces = let_('studioAces', clamp(acesNum.divide(acesDen) as any, float(0.0), float(1.0)) as any) as any;
        const gammaInv = float(1.0 / C.gamma);
        const mapped = let_(
            'studioMapped',
            pow(aces, vec3(gammaInv, gammaInv, gammaInv)) as any,
        ) as any;

        return_(vec4(mapped, float(1.0)));
    });

    return {
        vertex: vertexShader.toWGSL(),
        fragment: fragmentShader.toWGSL(vertexShader),
    };
}

/** 构建 Studio 屏幕空间天空着色器（全屏三角形；无 uniform/纹理绑定；与 VM `vs_sky`/`fs_sky` 一致）。 */
export function buildVmStudioSkyShaders(): VmRenderShaderSet
{
    const S = VM_STUDIO_SKY_CONSTANTS;
    const vUv = vec2(varying('vmStudioSkyUv', 0));
    const v3 = (c: readonly [number, number, number]) => vec3(float(c[0]), float(c[1]), float(c[2]));

    const vertexShader = vertex('main', () =>
    {
        const vid = let_('studioSkyVid', uint(builtin('gl_VertexID')) as any) as any;
        const xShift = let_('studioSkyXShift', vid.shiftLeft(uint(1))) as any;
        const x = let_(
            'studioSkyX',
            float(xShift.bitAnd(uint(2))).multiply(float(2.0)).subtract(float(1.0)) as any,
        ) as any;
        const y = let_(
            'studioSkyY',
            float(vid.bitAnd(uint(2))).multiply(float(2.0)).subtract(float(1.0)) as any,
        ) as any;

        gl_Position.assign(vec4(x, y, float(1.0), float(1.0)));
        vUv.assign(vec2(
            x.multiply(float(0.5)).add(float(0.5)) as any,
            float(0.5).subtract(y.multiply(float(0.5))) as any,
        ));
    });

    const fragmentShader = fragment('main', () =>
    {
        const center = vec2(float(S.center[0]), float(S.center[1]));
        const radialScale = vec2(float(S.radialScale[0]), float(S.radialScale[1]));
        const d = let_('studioSkyD', length(vUv.subtract(center).multiply(radialScale) as any) as any) as any;
        const topCol = v3(S.topColor);
        const midCol = v3(S.midColor);
        const warmHorizon = v3(S.warmHorizon);
        const botCol = v3(S.bottomColor);

        const vertical = let_(
            'studioSkyVertical',
            mix(topCol, botCol, smoothstep(0.0, 1.0, vUv.y) as any) as any,
        ) as any;
        const halo = let_(
            'studioSkyHalo',
            mix(midCol, vertical, smoothstep(S.haloInner, S.haloOuter, d) as any) as any,
        ) as any;
        const horizonY = let_(
            'studioSkyHorizonY',
            vUv.y.subtract(float(S.horizonY)).multiply(float(S.horizonFreq)) as any,
        ) as any;
        const rimWarmMask = let_(
            'studioSkyRimMask',
            exp(pow(horizonY, float(2.0)).negate() as any) as any,
        ) as any;
        const rimWarm = let_(
            'studioSkyRimWarm',
            warmHorizon
                .multiply(rimWarmMask)
                .multiply(float(1.0).subtract(smoothstep(S.rimWarmInner, S.rimWarmOuter, d) as any))
                .multiply(float(S.rimWarmWeight)) as any,
        ) as any;

        return_(vec4(halo.add(rimWarm) as any, float(0.0)));
    });

    return {
        vertex: vertexShader.toWGSL(),
        fragment: fragmentShader.toWGSL(vertexShader),
    };
}
