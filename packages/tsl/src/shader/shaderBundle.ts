import type { Fragment } from './fragment';
import type { Vertex } from './vertex';
import { Sampler } from '../glsl/sampler/sampler';
import { GLSLVersion, GlslUnsupportedError } from '../glsl/glslCapabilities';

/**
 * 属性布局描述。
 */
export interface TslAttributeLayout
{
    readonly name: string;
    readonly location: number;
    readonly glslType?: string;
    readonly wgslType?: string;
}

/**
 * 结构体成员布局描述。
 */
export interface TslStructMemberLayout
{
    readonly name: string;
    readonly kind: 'struct' | 'array' | 'value' | 'unknown';
    readonly glslType?: string;
    readonly wgslType?: string;
    readonly length?: number;
    readonly structName?: string;
}

/**
 * uniform 布局描述。
 */
export interface TslUniformLayout
{
    readonly name: string;
    readonly kind: 'struct' | 'plain';
    readonly group: number;
    readonly binding?: number;
    readonly glslType?: string;
    readonly wgslType?: string;
    readonly structName?: string;
    /** 同一 uniform 在 vertex / fragment 中可能使用不同 struct 名（如阴影 UBO）时的全部块名。 */
    readonly blockNames?: readonly string[];
    readonly members?: readonly TslStructMemberLayout[];
}

/**
 * 纹理采样器布局描述。
 */
export interface TslSamplerLayout
{
    readonly name: string;
    readonly glslSamplerType: string;
    readonly wgslTextureType: string;
    readonly wgslSamplerType: string;
    readonly textureOnly: boolean;
    readonly isDepth: boolean;
    readonly group: number;
    readonly binding?: number;
}

/**
 * varying 布局描述。
 */
export interface TslVaryingLayout
{
    readonly name: string;
    readonly location: number;
    readonly glslType?: string;
    readonly wgslType?: string;
    readonly interpolation: string;
    readonly sampling: string;
}

/**
 * 片段输出布局描述。
 */
export interface TslFragmentOutputLayout
{
    readonly location: number;
    readonly name: string;
}

/**
 * GLSL 精度声明描述（显式 / 默认 / 顶点内置）。
 */
export interface TslPrecisionLayout
{
    readonly stage: 'vertex' | 'fragment';
    readonly type: string;
    readonly precision: 'lowp' | 'mediump' | 'highp';
    readonly source: 'explicit' | 'default' | 'builtin';
}

/**
 * 统一渲染状态描述（与 RenderPipeline.primitive / depthStencil / targets 的公共字段对齐）。
 */
export interface TslRenderStateLayout
{
    readonly topology?: string;
    readonly cullFace?: 'back' | 'front' | 'none';
    readonly frontFace?: 'ccw' | 'cw';
    readonly depthWriteEnabled?: boolean;
    readonly depthCompare?: string;
    readonly blend?: boolean;
    readonly colorTargetCount?: number;
}

/**
 * 管线变体映射：同一份 TSL 定义到 WebGPU / WebGL2 / WebGL1 目标的源码键与入口点。
 */
export interface TslPipelineVariantLayout
{
    readonly target: 'webgpu' | 'webgl2' | 'webgl1';
    readonly language: 'wgsl' | 'glsl-es3' | 'glsl-es1';
    readonly shaderKey: 'wgsl' | 'es3' | 'es1';
    readonly vertexEntryPoint: string;
    readonly fragmentEntryPoint: string;
    readonly vertexSourceAvailable: boolean;
    readonly fragmentSourceAvailable: boolean;
}

/**
 * 统一渲染数据描述（uniform / binding / attribute 布局、纹理采样器、内置变量、片元输出、
 * 精度声明、渲染状态与管线变体映射）。
 */
export interface TslShaderLayout
{
    readonly attributes: readonly TslAttributeLayout[];
    readonly uniforms: readonly TslUniformLayout[];
    readonly samplers: readonly TslSamplerLayout[];
    readonly varyings: readonly TslVaryingLayout[];
    readonly vertexBuiltins: readonly string[];
    readonly fragmentBuiltins: readonly string[];
    readonly fragmentOutputs: readonly TslFragmentOutputLayout[];
    readonly precisions: readonly TslPrecisionLayout[];
    readonly state?: TslRenderStateLayout;
    readonly variants: {
        readonly wgsl: TslPipelineVariantLayout;
        readonly glslEs3: TslPipelineVariantLayout;
        readonly glslEs1: TslPipelineVariantLayout;
    };
}

/**
 * 编译后的着色器代码集合（按目标后端分层）。
 */
export interface TslCompiledShaderSet
{
    /** WebGPU WGSL 代码。 */
    readonly wgsl: { readonly vertex: string; readonly fragment: string };
    /** GLSL 代码：es3 = GLSL ES 3.00（WebGL2），es1 = GLSL ES 1.00（WebGL1 能力子集）。 */
    readonly glsl: {
        readonly es3?: { readonly vertex: string; readonly fragment: string };
        readonly es1?: { readonly vertex: string; readonly fragment: string };
    };
    /** 各 GLSL 目标编译失败的原因（不支持的特性等；不静默）。 */
    readonly errors: {
        readonly es3?: string;
        readonly es1?: string;
    };
    /** 统一渲染数据布局。 */
    readonly layout: TslShaderLayout;
    /** 各目标的能力降级说明（显式记录而非静默降级）。 */
    readonly degradations: {
        /** WebGL1（GLSL ES 1.00）子集相对完整能力省略的特性。 */
        readonly webgl1: readonly string[];
    };
}

/**
 * 编译选项。
 */
export interface CompileTslShaderOptions
{
    /** 是否尝试生成 GLSL ES 1.00（WebGL1 子集；默认 false，避免无谓构建）。 */
    readonly includeGlsl1?: boolean;
    /**
     * GLSL ES 1.00 目标的可选构建函数。
     *
     * 当同一份材质定义需要按 WebGL1 能力子集裁剪节点（如 StandardMaterial 在 WebGL1
     * 省略阴影比较 / 点光源数组 / 环境立方体贴图）时提供；缺省复用主构建函数。
     */
    readonly buildGlsl1?: () => { vertex: Vertex; fragment: Fragment };
    /** GLSL ES 3.00（WebGL2）目标的可选构建函数（按 WebGL 深度/纹理坐标约定调整变体）。 */
    readonly buildGlsl3?: () => { vertex: Vertex; fragment: Fragment };
    /** WebGL1 子集省略的特性列表（显式记录到 degradations.webgl1）。 */
    readonly webgl1Degradations?: readonly string[];
    /** 可选：统一渲染状态（与材质 RenderPipeline 默认状态对齐，写入 layout.state）。 */
    readonly state?: TslRenderStateLayout;
    /**
     * 是否严格模式：GLSL 生成失败时直接抛出异常（默认 false，把原因记在 errors 中供调用方降级）。
     */
    readonly strictGlsl?: boolean;
}

/**
 * 同一套 TSL 着色器定义编译为多目标代码 + 统一渲染数据描述。
 *
 * - WGSL：WebGPU（@feng3d/webgpu）
 * - GLSL ES 3.00：WebGL2（@feng3d/webgl）
 * - GLSL ES 1.00：WebGL1 能力子集（不支持的特性显式记录在 errors.es1）
 *
 * @param build 构建一次 TSL vertex / fragment 的函数（同一份定义）
 * @param options 编译选项
 * @returns 多目标代码与布局描述
 */
export function compileTslShaderSet(
    build: () => { vertex: Vertex; fragment: Fragment },
    options: CompileTslShaderOptions = {},
): TslCompiledShaderSet
{
    const { vertex, fragment } = build();

    // WebGPU 目标（先构建，保持既有 WGSL 输出逐字节不变）
    const wgslVertex = vertex.toWGSL();
    const wgslFragment = fragment.toWGSL(vertex);

    const errors: { es3?: string; es1?: string } = {};
    const glsl: {
        es3?: { vertex: string; fragment: string };
        es1?: { vertex: string; fragment: string };
    } = {};

    const compileGlsl = (version: GLSLVersion): { vertex: string; fragment: string } | undefined =>
    {
        try
        {
            if (version === 1 && options.buildGlsl1)
            {
                const glsl1 = options.buildGlsl1();

                return { vertex: glsl1.vertex.toGLSL(1), fragment: glsl1.fragment.toGLSL(1) };
            }
            if (version === 2 && options.buildGlsl3)
            {
                const glsl3 = options.buildGlsl3();

                return { vertex: glsl3.vertex.toGLSL(2), fragment: glsl3.fragment.toGLSL(2) };
            }

            return { vertex: vertex.toGLSL(version), fragment: fragment.toGLSL(version) };
        }
        catch (error)
        {
            const key = version === 2 ? 'es3' : 'es1';
            errors[key] = error instanceof Error ? error.message : String(error);
            if (options.strictGlsl)
            {
                if (error instanceof GlslUnsupportedError || error instanceof Error)
                {
                    throw error;
                }
                throw new Error(String(error));
            }

            return undefined;
        }
    };

    // GLSL ES 3.00（WebGL2）
    const es3 = compileGlsl(2);
    if (es3) (glsl as { es3?: { vertex: string; fragment: string } }).es3 = es3;

    // GLSL ES 1.00（WebGL1 子集）——仅显式要求时构建
    if (options.includeGlsl1)
    {
        const es1 = compileGlsl(1);
        if (es1) (glsl as { es1?: { vertex: string; fragment: string } }).es1 = es1;
    }

    // 统一布局（含实际可用目标源码的管线变体映射）
    const layout = describeTslShaderLayout(vertex, fragment, options.state, {
        glslEs3: !!glsl.es3,
        glslEs1: !!glsl.es1,
    });

    return {
        wgsl: { vertex: wgslVertex, fragment: wgslFragment },
        glsl,
        errors,
        layout,
        degradations: { webgl1: options.includeGlsl1 ? (options.webgl1Degradations ?? []) : [] },
    };
}

/**
 * 从 TSL vertex / fragment 依赖中提取统一渲染数据布局。
 *
 * @param vertex 顶点着色器
 * @param fragment 片段着色器
 * @param state 可选统一渲染状态
 * @param variantAvailability 各 GLSL 目标源码是否可用
 * @returns 布局描述
 */
export function describeTslShaderLayout(
    vertex: Vertex,
    fragment: Fragment,
    state?: TslRenderStateLayout,
    variantAvailability?: { readonly glslEs3: boolean; readonly glslEs1: boolean },
): TslShaderLayout
{
    const vertexDeps = vertex.getAnalyzedDependencies();
    const fragmentDeps = fragment.getAnalyzedDependencies();

    const attributes: TslAttributeLayout[] = globalThis.Array.from(vertexDeps.attributes).map((attr) => ({
        name: attr.name,
        location: attr.getEffectiveLocation(),
        glslType: attr.value?.glslType,
        wgslType: attr.value?.wgslType,
    }));

    const uniforms: TslUniformLayout[] = [];
    const uniformByName = new Map<string, { layout: TslUniformLayout; blockNames: string[]; }>();
    for (const deps of [vertexDeps, fragmentDeps])
    {
        const structMap = new Map(deps.structUniforms.map((info) => [info.uniform, info]));
        for (const uniform of deps.uniforms)
        {
            const structInfo = structMap.get(uniform);
            const existing = uniformByName.get(uniform.name);
            if (existing)
            {
                // 同一 uniform 在另一阶段可能用不同 struct 名（如 shadowData：ShadowVPUniforms / ShadowUniforms）
                if (structInfo && existing.layout.kind === 'struct' && existing.layout.structName !== structInfo.structDef.name)
                {
                    existing.blockNames.push(structInfo.structDef.name);
                }
                continue;
            }
            if (structInfo)
            {
                const blockNames = [structInfo.structDef.name];
                const layout: TslUniformLayout = {
                    name: uniform.name,
                    kind: 'struct',
                    group: uniform.getEffectiveGroup(),
                    binding: uniform.getEffectiveBinding(),
                    glslType: structInfo.structDef.name,
                    wgslType: structInfo.structDef.name,
                    structName: structInfo.structDef.name,
                    blockNames,
                    members: structInfo.structDef.getMemberLayout(),
                };
                uniforms.push(layout);
                uniformByName.set(uniform.name, { layout, blockNames });
            }
            else
            {
                const layout: TslUniformLayout = {
                    name: uniform.name,
                    kind: 'plain',
                    group: uniform.getEffectiveGroup(),
                    binding: uniform.getEffectiveBinding(),
                    glslType: uniform.value?.glslType,
                    wgslType: uniform.value?.wgslType,
                };
                uniforms.push(layout);
                uniformByName.set(uniform.name, { layout, blockNames: [] });
            }
        }
    }

    const samplers: TslSamplerLayout[] = [];
    const seenSamplers = new Set<string>();
    for (const deps of [vertexDeps, fragmentDeps])
    {
        for (const sampler of deps.samplers)
        {
            if (!(sampler instanceof Sampler)) continue;
            if (seenSamplers.has(sampler.uniform.name)) continue;
            seenSamplers.add(sampler.uniform.name);
            const d = sampler.describe();
            samplers.push({
                name: d.name,
                glslSamplerType: d.glslSamplerType,
                wgslTextureType: d.wgslTextureType,
                wgslSamplerType: d.wgslSamplerType,
                textureOnly: d.textureOnly,
                isDepth: d.isDepth,
                group: d.group,
                binding: d.binding,
            });
        }
    }

    const varyings: TslVaryingLayout[] = globalThis.Array.from(fragmentDeps.varyings).map((v) => ({
        name: v.name,
        location: v.getEffectiveLocation(),
        glslType: v.value?.glslType,
        wgslType: v.value?.wgslType,
        interpolation: v.interpolation,
        sampling: v.sampling,
    }));

    const vertexBuiltins = globalThis.Array.from(vertexDeps.builtins).map((b) => b.builtinName);
    const fragmentBuiltins = globalThis.Array.from(fragmentDeps.builtins).map((b) => b.builtinName);

    const fragmentOutputs: TslFragmentOutputLayout[] = fragmentDeps.fragColors.size > 0
        ? globalThis.Array.from(fragmentDeps.fragColors).sort((a, b) => a.location - b.location).map((fc) => ({ location: fc.location, name: fc.name }))
        : [{ location: 0, name: 'fragColor' }];

    // 精度声明：顶点场景内置 highp float/int；片段按 fragment.ts 的显式声明 + 默认精度规则汇总
    const precisionEntries: TslPrecisionLayout[] = [
        { stage: 'vertex', type: 'float', precision: 'highp', source: 'builtin' },
        { stage: 'vertex', type: 'int', precision: 'highp', source: 'builtin' },
    ];
    const explicitPrecisions = new Map<string, TslPrecisionLayout>();
    for (const prec of fragmentDeps.precisions)
    {
        explicitPrecisions.set(prec.type, {
            stage: 'fragment',
            type: prec.type,
            precision: prec.value,
            source: 'explicit',
        });
    }
    if (!explicitPrecisions.has('float'))
    {
        explicitPrecisions.set('float', { stage: 'fragment', type: 'float', precision: 'highp', source: 'default' });
    }
    const samplerPrecisionDefaults: Record<string, 'lowp' | 'highp'> = {
        sampler2DArray: 'lowp',
        sampler3D: 'lowp',
        sampler2DShadow: 'highp',
        usampler2D: 'highp',
    };
    for (const sampler of samplers)
    {
        const defaultValue = samplerPrecisionDefaults[sampler.glslSamplerType];
        if (defaultValue && !explicitPrecisions.has(sampler.glslSamplerType))
        {
            explicitPrecisions.set(sampler.glslSamplerType, {
                stage: 'fragment',
                type: sampler.glslSamplerType,
                precision: defaultValue,
                source: 'default',
            });
        }
    }
    precisionEntries.push(...explicitPrecisions.values());

    const glslEs3Available = variantAvailability?.glslEs3 ?? false;
    const glslEs1Available = variantAvailability?.glslEs1 ?? false;
    const variants = {
        wgsl: {
            target: 'webgpu' as const,
            language: 'wgsl' as const,
            shaderKey: 'wgsl' as const,
            vertexEntryPoint: vertex.name,
            fragmentEntryPoint: fragment.name,
            vertexSourceAvailable: true,
            fragmentSourceAvailable: true,
        },
        glslEs3: {
            target: 'webgl2' as const,
            language: 'glsl-es3' as const,
            shaderKey: 'es3' as const,
            vertexEntryPoint: vertex.name,
            fragmentEntryPoint: fragment.name,
            vertexSourceAvailable: glslEs3Available,
            fragmentSourceAvailable: glslEs3Available,
        },
        glslEs1: {
            target: 'webgl1' as const,
            language: 'glsl-es1' as const,
            shaderKey: 'es1' as const,
            vertexEntryPoint: vertex.name,
            fragmentEntryPoint: fragment.name,
            vertexSourceAvailable: glslEs1Available,
            fragmentSourceAvailable: glslEs1Available,
        },
    };

    return {
        attributes,
        uniforms,
        samplers,
        varyings,
        vertexBuiltins,
        fragmentBuiltins,
        fragmentOutputs,
        precisions: precisionEntries,
        state,
        variants,
    };
}
