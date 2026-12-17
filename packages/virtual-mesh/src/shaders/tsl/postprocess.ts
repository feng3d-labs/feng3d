/**
 * 虚拟几何 HDR 后处理链（TSL；M2 #1061 Phase B 最小统一 + Phase C 抗锯齿/屏幕空间 AO）。
 *
 * 流程：PBR 着色写 `rgba16float` HDR 场景目标 → 本全屏 pass 读取 HDR →
 * 可选 FXAA（luma 边缘检测 + 方向搜索，采样 HDR 纹理）→ 可选深度屏幕空间 AO（读 depth32float 深度，
 * 12 方向邻域比较视空间深度）→ 曝光 + 色调映射（0=线性 / 1=Reinhard / 2=ACES）+ gamma 2.2 编码 →
 * 以 `src-alpha / one-minus-src-alpha` 混合写回画布：
 * - 保留主 pass 背景/天空盒：画布 `loadOp:'load'`，几何（alpha=1）覆盖，透明区域保留主 pass 已绘制背景/天空盒；
 * - 不保留背景：画布 `loadOp:'clear'`（`VIRTUAL_MESH_BACKGROUND`），透明区域保留背景色。
 *
 * 绑定（group 0）：0 vmPostUniforms / 2-3 hdrTexture（sampler2D）/ 4 depthTexture（depthSampler，textureLoad 裸深度）。
 * MSAA 4× 时 AO 自动关闭（深度附件为多重采样纹理，不参与后处理采样）。
 */
import {
    abs,
    builtin,
    clamp,
    depthSampler,
    dot,
    float,
    fragment,
    gl_Position,
    if_,
    let_,
    max,
    min,
    return_,
    sampler2D,
    select,
    struct,
    texture,
    uniform,
    uint,
    var_,
    varying,
    vec2,
    vec3,
    vec4,
    vertex,
} from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';
import { acesToneMapVec3, reinhardToneMapVec3, srgbEncodeVec3 } from './tonemap';

export interface VmPostShaderSet
{
    readonly vertex: string;
    readonly fragment: string;
}

/** 后处理 uniform 结构体（96 B）：params + background + params2(fxaa/invSize) + params3(ao) + params4(camera)。 */
export function vmPostUniformsStruct(): StructType<StructMembers>
{
    return struct('VmPostUniforms', {
        /** params=(exposure, toneMapMode, gammaMode, 保留) */
        params: vec4,
        /** rgb=背景色, a=alpha */
        background: vec4,
        /** params2=(fxaaEnabled, invWidth, invHeight, 保留) */
        params2: vec4,
        /** params3=(aoEnabled, aoIntensity, aoRadiusWorld, aoBiasWorld) */
        params3: vec4,
        /** params4=(near, far, projScale, 保留) */
        params4: vec4,
    });
}

/** FXAA 常量（与 quality/antialiasing.ts 同值） */
const FXAA_EDGE_THRESHOLD_MIN = 0.0312;
const FXAA_EDGE_THRESHOLD_MAX = 0.125;

/** 构建全屏后处理 WGSL（vertex + fragment）。 */
export function buildVmPostShaders(): VmPostShaderSet
{
    const vid = uint(builtin('gl_VertexID'));
    const vUv = vec2(varying('vmPostUv', 0));

    const vertexShader = vertex('main', () =>
    {
        // 全屏三角形：(-1,-1), (3,-1), (-1,3)
        const x = let_('postX', select(vid.equals(uint(0)), float(-1.0), select(vid.equals(uint(1)), float(3.0), float(-1.0))));
        const y = let_('postY', select(vid.equals(uint(0)), float(-1.0), select(vid.equals(uint(1)), float(-1.0), float(3.0))));

        gl_Position.assign(vec4(x, y, float(0.0), float(1.0)));
        // uv：WebGPU 纹理坐标原点在左上，NDC y 向上 → v = 0.5 - y*0.5（避免 HDR 目标采样上下翻转）
        vUv.assign(vec2(x.multiply(float(0.5)).add(float(0.5)), float(0.5).subtract(y.multiply(float(0.5)))));
    });

    const PostUniforms = vmPostUniformsStruct();
    const u = PostUniforms(uniform('vmPostUniforms', 0, 0)) as any;
    const hdrTex = sampler2D(uniform('hdrTexture', 0, 2));
    const depthTex = depthSampler(uniform('depthTexture', 0, 4));
    const uv = vec2(varying('vmPostUv', 0));
    const lumaW = vec3(float(0.299), float(0.587), float(0.114));

    const fragmentShader = fragment('main', () =>
    {
        const hdrCenter = let_('postHdr', texture(hdrTex, uv) as any) as any;
        const hdrColor = var_('postHdrColor', hdrCenter) as any;
        const invSize = let_('postInvSize', vec2(u.params2.y, u.params2.z) as any) as any;

        // ---- FXAA（Phase C；仅 postProcess 开启且 antiAliasing='fxaa' 时生效） ----
        // WGSL 要求 textureSample 处于均匀控制流：所有采样在 if 之前无条件执行，if 内只做加权选择。
        const uvNW = let_('postUvNW', uv.add(vec2(invSize.x.negate(), invSize.y.negate())) as any) as any;
        const uvNE = let_('postUvNE', uv.add(vec2(invSize.x, invSize.y.negate())) as any) as any;
        const uvSW = let_('postUvSW', uv.add(vec2(invSize.x.negate(), invSize.y)) as any) as any;
        const uvSE = let_('postUvSE', uv.add(vec2(invSize.x, invSize.y)) as any) as any;
        const cNW = let_('postCpxNW', texture(hdrTex, uvNW) as any) as any;
        const cNE = let_('postCpxNE', texture(hdrTex, uvNE) as any) as any;
        const cSW = let_('postCpxSW', texture(hdrTex, uvSW) as any) as any;
        const cSE = let_('postCpxSE', texture(hdrTex, uvSE) as any) as any;
        const lumaM = let_('postLumaM', dot(hdrCenter.xyz, lumaW) as any) as any;
        const lumaNW = let_('postLumaNW', dot(cNW.xyz, lumaW) as any) as any;
        const lumaNE = let_('postLumaNE', dot(cNE.xyz, lumaW) as any) as any;
        const lumaSW = let_('postLumaSW', dot(cSW.xyz, lumaW) as any) as any;
        const lumaSE = let_('postLumaSE', dot(cSE.xyz, lumaW) as any) as any;
        const lumaMin = let_(
            'postLumaMin',
            min(min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)), lumaM) as any,
        ) as any;
        const lumaMax = let_(
            'postLumaMax',
            max(max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)), lumaM) as any,
        ) as any;
        const lumaRange = let_('postLumaRange', lumaMax.subtract(lumaMin) as any) as any;
        const lumaThresh = let_(
            'postLumaThresh',
            max(float(FXAA_EDGE_THRESHOLD_MIN), lumaMax.multiply(float(FXAA_EDGE_THRESHOLD_MAX)) as any) as any,
        ) as any;
        // 方向 = 对角 luma 差；偏保守搜索步长（±0.5 纹素），避免远处几何被过度模糊
        const dirX = let_(
            'postDirX',
            (lumaNW.add(lumaNE) as any).subtract(lumaSW.add(lumaSE)) as any,
        ) as any;
        const dirY = let_(
            'postDirY',
            (lumaNW.add(lumaSW) as any).subtract(lumaNE.add(lumaSE)) as any,
        ) as any;
        const dirReduce = let_(
            'postDirReduce',
            max(
                lumaNW.add(lumaNE).add(lumaSW).add(lumaSE).multiply(float(0.03125)) as any,
                float(0.0078125),
            ) as any,
        ) as any;
        const dirMin = let_(
            'postDirMin',
            min(abs(dirX) as any, abs(dirY) as any).add(dirReduce) as any,
        ) as any;
        const rcp = let_('postDirRcp', float(1.0).divide(dirMin) as any) as any;
        const stepX = let_(
            'postStepX',
            clamp(dirX.multiply(rcp) as any, float(-8.0), float(8.0)).multiply(invSize.x) as any,
        ) as any;
        const stepY = let_(
            'postStepY',
            clamp(dirY.multiply(rcp) as any, float(-8.0), float(8.0)).multiply(invSize.y) as any,
        ) as any;
        const uvA = let_(
            'postUvA',
            uv.add(vec2(stepX.multiply(float(-0.16666667)), stepY.multiply(float(-0.16666667))) as any) as any,
        ) as any;
        const uvB = let_(
            'postUvB',
            uv.add(vec2(stepX.multiply(float(0.16666667)), stepY.multiply(float(0.16666667))) as any) as any,
        ) as any;
        const uvC = let_(
            'postUvC',
            uv.add(vec2(stepX.multiply(float(-0.5)), stepY.multiply(float(-0.5))) as any) as any,
        ) as any;
        const uvD = let_(
            'postUvD',
            uv.add(vec2(stepX.multiply(float(0.5)), stepY.multiply(float(0.5))) as any) as any,
        ) as any;
        const cA = let_('postCpxA', texture(hdrTex, uvA) as any) as any;
        const cB = let_('postCpxB', texture(hdrTex, uvB) as any) as any;
        const cC = let_('postCpxC', texture(hdrTex, uvC) as any) as any;
        const cD = let_('postCpxD', texture(hdrTex, uvD) as any) as any;
        const rgbA = let_(
            'postRgbA',
            cA.xyz.add(cB.xyz).multiply(float(0.5)) as any,
        ) as any;
        const rgbB = let_(
            'postRgbB',
            rgbA.multiply(float(0.5)).add(cC.xyz.add(cD.xyz).multiply(float(0.25)) as any) as any,
        ) as any;
        const lumaB = let_('postLumaB', dot(rgbB, lumaW) as any) as any;
        const outOfRange = let_(
            'postOutOfRange',
            lumaB.lessThan(lumaMin).or(lumaB.greaterThan(lumaMax)) as any,
        ) as any;
        const fxaaRgb = let_('postFxaaRgb', select(outOfRange, rgbA, rgbB) as any) as any;

        if_(u.params2.x.greaterThan(float(0.5)).and(lumaRange.greaterThan(lumaThresh)), () =>
        {
            hdrColor.assign(vec4(fxaaRgb, hdrColor.w) as any);
        });

        // ---- 深度屏幕空间 AO / 接触遮蔽（Phase C；MSAA 4× 或 overlay 场景禁用） ----
        if_(u.params3.x.greaterThan(float(0.5)), () =>
        {
            const near = let_('postAONear', u.params4.x as any) as any;
            const far = let_('postAOFar', u.params4.y as any) as any;
            const projScale = let_('postAOProj', u.params4.z as any) as any;
            const aoRadius = let_('postAORadius', u.params3.z as any) as any;
            const aoBias = let_('postAOBias', u.params3.w as any) as any;
            const aoIntensity = let_('postAOIntensity', u.params3.y as any) as any;
            const depthRaw = texture(depthTex, uv) as any;
            const depthC = let_('postAODepth', depthRaw.r as any) as any;
            const farMinusNear = let_('postAOFarMinusNear', far.subtract(near) as any) as any;
            const denomC = let_(
                'postAODenomC',
                max(far.subtract(depthC.multiply(farMinusNear)) as any, float(1e-6)) as any,
            ) as any;
            const viewZC = let_('postAOViewZC', near.multiply(far).divide(denomC) as any) as any;
            const radiusPx = let_(
                'postAORadiusPx',
                clamp(aoRadius.multiply(projScale).divide(max(viewZC, float(1e-4))) as any, float(1.0), float(48.0)) as any,
            ) as any;
            const occlusion = var_('postAOOcclusion', float(0.0)) as any;
            const sampleCount = 12;

            for (let i = 0; i < sampleCount; i++)
            {
                // 黄金角螺旋 12 方向（固定常量，无噪声纹理/抖动）
                const angle = i * 2.399963229728653;
                const radiusT = Math.sqrt((i + 0.5) / sampleCount);
                const dx = Math.cos(angle) * radiusT;
                const dy = Math.sin(angle) * radiusT;
                const sampleUv = let_(
                    `postAOUv${i}`,
                    vec2(
                        clamp(uv.x.add(invSize.x.multiply(radiusPx).multiply(float(dx)) as any) as any, float(0.0), float(1.0)) as any,
                        clamp(uv.y.add(invSize.y.multiply(radiusPx).multiply(float(dy)) as any) as any, float(0.0), float(1.0)) as any,
                    ) as any,
                ) as any;
                const sampleRaw = texture(depthTex, sampleUv) as any;
                const depthS = let_(`postAODepthS${i}`, sampleRaw.r as any) as any;
                const denomS = let_(
                    `postAODenomS${i}`,
                    max(far.subtract(depthS.multiply(farMinusNear)) as any, float(1e-6)) as any,
                ) as any;
                const viewZS = let_(`postAOViewZS${i}`, near.multiply(far).divide(denomS) as any) as any;
                const closer = let_(`postAOCloser${i}`, viewZC.subtract(viewZS) as any) as any;
                const contrib = let_(
                    `postAOContrib${i}`,
                    clamp(closer.subtract(aoBias).divide(max(aoRadius, float(1e-6))) as any, float(0.0), float(1.0))
                        .multiply(float(1 - 0.5 * radiusT)) as any,
                ) as any;
                const valid = let_(
                    `postAOSampleValid${i}`,
                    depthS.lessThan(float(0.99999)).and(depthC.lessThan(float(0.99999))) as any,
                ) as any;
                const contribution = let_(
                    `postAOSampleContrib${i}`,
                    select(valid, contrib, float(0.0)) as any,
                ) as any;

                occlusion.assign(occlusion.add(contribution));
            }
            const ao = let_(
                'postAO',
                clamp(float(1.0).subtract(occlusion.multiply(aoIntensity).divide(float(sampleCount)) as any), float(0.0), float(1.0)) as any,
            ) as any;
            const aoRgb = let_('postAoRgb', hdrColor.xyz.multiply(ao) as any) as any;

            hdrColor.assign(vec4(aoRgb, hdrColor.w) as any);
        });

        const exposure = let_('postExposure', u.params.x as any) as any;
        const toneMode = let_('postToneMode', u.params.y as any) as any;
        const color = var_('postColor', clamp(hdrColor.xyz.multiply(exposure) as any, 0, 1) as any) as any;

        if_(toneMode.greaterThan(float(1.5)), () =>
        {
            color.assign(acesToneMapVec3(hdrColor.xyz, exposure));
        }).else(() =>
        {
            if_(toneMode.greaterThan(float(0.5)), () =>
            {
                color.assign(reinhardToneMapVec3(hdrColor.xyz, exposure));
            });
        });

        const encoded = let_('postEncoded', select(u.params.z.greaterThan(float(0.5)), srgbEncodeVec3(color), color) as any) as any;

        return_(vec4(encoded, hdrColor.w));
    });

    return {
        vertex: vertexShader.toWGSL(),
        fragment: fragmentShader.toWGSL(vertexShader),
    };
}
