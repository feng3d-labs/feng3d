/**
 * 虚拟几何 HDR 后处理链（TSL；M2 #1061 Phase B 最小统一）。
 *
 * 流程：PBR 着色写 `rgba16float` HDR 场景目标（透明背景 alpha=0）→ 本全屏 pass 读取 HDR，
 * 按 `vmPostUniforms` 做曝光 + 色调映射（0=线性 / 1=Reinhard / 2=ACES）+ gamma 2.2 编码，
 * 以 `src-alpha / one-minus-src-alpha` 混合写回画布：
 * - `postProcess=true` + 保留主 pass 背景/天空盒：画布 `loadOp:'load'`，几何（alpha=1）覆盖，
 *   透明区域保留主 pass 已绘制的背景/天空盒；
 * - 不保留背景：画布 `loadOp:'clear'`（`VIRTUAL_MESH_BACKGROUND`），透明区域保留背景色。
 *
 * 抗锯齿：本最小实现不含 MSAA/FXAA（画质差异与后续见 docs/virtual-mesh-quality.md）。
 */
import { builtin, clamp, float, fragment, gl_Position, if_, let_, return_, select, sampler2D, struct, texture, uniform, uint, var_, varying, vec2, vec4, vertex } from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';
import { acesToneMapVec3, reinhardToneMapVec3, srgbEncodeVec3 } from './tonemap';

export interface VmPostShaderSet
{
    readonly vertex: string;
    readonly fragment: string;
}

/** 后处理 uniform 结构体（32 B）：params=(exposure, toneMapMode, gammaMode, 保留) + background=(rgb, a)。 */
export function vmPostUniformsStruct(): StructType<StructMembers>
{
    return struct('VmPostUniforms', {
        params: vec4,
        background: vec4,
    });
}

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
    const uv = vec2(varying('vmPostUv', 0));

    const fragmentShader = fragment('main', () =>
    {
        const hdr = let_('postHdr', texture(hdrTex, uv) as any) as any;
        const exposure = let_('postExposure', u.params.x as any) as any;
        const toneMode = let_('postToneMode', u.params.y as any) as any;
        const color = var_('postColor', clamp(hdr.xyz.multiply(exposure) as any, 0, 1) as any) as any;

        if_(toneMode.greaterThan(float(1.5)), () =>
        {
            color.assign(acesToneMapVec3(hdr.xyz, exposure));
        }).else(() =>
        {
            if_(toneMode.greaterThan(float(0.5)), () =>
            {
                color.assign(reinhardToneMapVec3(hdr.xyz, exposure));
            });
        });

        const encoded = let_('postEncoded', select(u.params.z.greaterThan(float(0.5)), srgbEncodeVec3(color), color) as any) as any;

        return_(vec4(encoded, hdr.w));
    });

    return {
        vertex: vertexShader.toWGSL(),
        fragment: fragmentShader.toWGSL(vertexShader),
    };
}
