import { getBuildParam } from '../core/buildShader';

/**
 * GLSL 目标版本。
 * - `1`：GLSL ES 1.00（WebGL1 能力子集）
 * - `2`：GLSL ES 3.00（WebGL2）
 */
export type GLSLVersion = 1 | 2;

/**
 * GLSL 能力标志（WebGL1 / WebGL2 能力分层）。
 */
export interface GlslCapabilities
{
    /** GLSL ES 版本。 */
    readonly version: GLSLVersion;
    /** 是否支持 Uniform Block（UBO）。 */
    readonly uniformBlocks: boolean;
    /** 是否支持显式 attribute location（`layout(location = n)`）。 */
    readonly explicitAttributeLocations: boolean;
    /** 是否支持整数 / 无符号整数类型（`int` / `uint` / `ivec*` / `uvec*`）。 */
    readonly integerTypes: boolean;
    /** 是否支持无符号整数类型（`uint` / `uvec*`）。 */
    readonly uintTypes: boolean;
    /** 是否支持纹理数组（`sampler2DArray`）。 */
    readonly textureArrays: boolean;
    /** 是否支持 3D 纹理（`sampler3D`）。 */
    readonly texture3D: boolean;
    /** 是否支持整数纹理采样器（`usampler2D` / `isampler2D`）。 */
    readonly integerSamplers: boolean;
    /** 是否支持阴影比较采样器（`sampler2DShadow`）。 */
    readonly comparisonSamplers: boolean;
    /** 是否支持 `texelFetch` / `texelFetchOffset`。 */
    readonly texelFetch: boolean;
    /** 是否支持 `textureLod`（显式 LOD）。 */
    readonly textureLod: boolean;
    /** 是否支持 `textureGrad`。 */
    readonly textureGrad: boolean;
    /** 是否支持 `textureSize`。 */
    readonly textureSize: boolean;
    /** 是否支持 `dFdx` / `dFdy`（ES1 需扩展，默认不启用）。 */
    readonly derivatives: boolean;
    /** 是否支持 `gl_VertexID`。 */
    readonly vertexId: boolean;
    /** 是否支持 `gl_InstanceID`。 */
    readonly instanceId: boolean;
    /** 是否支持 `uint` 循环变量（`forU32_`）。 */
    readonly uintLoops: boolean;
    /** 是否支持 uniform 结构体（ES1 用普通 struct uniform，ES3 用 UBO）。 */
    readonly structUniforms: boolean;
    /** 是否支持 texture 函数（ES3）还是必须用 texture2D / textureCube（ES1）。 */
    readonly genericTextureFunction: boolean;
    /** 是否支持 WebGPU 独有的 compute / storage / atomics / barrier。 */
    readonly compute: boolean;
}

/** WebGL1（GLSL ES 1.00）能力表。 */
const GLSL1_CAPABILITIES: GlslCapabilities = Object.freeze({
    version: 1,
    uniformBlocks: false,
    explicitAttributeLocations: false,
    integerTypes: true,
    uintTypes: false,
    textureArrays: false,
    texture3D: false,
    integerSamplers: false,
    comparisonSamplers: false,
    texelFetch: false,
    textureLod: false,
    textureGrad: false,
    textureSize: false,
    derivatives: false,
    vertexId: false,
    instanceId: false,
    uintLoops: false,
    structUniforms: true,
    genericTextureFunction: false,
    compute: false,
});

/** WebGL2（GLSL ES 3.00）能力表。 */
const GLSL2_CAPABILITIES: GlslCapabilities = Object.freeze({
    version: 2,
    uniformBlocks: true,
    explicitAttributeLocations: true,
    integerTypes: true,
    uintTypes: true,
    textureArrays: true,
    texture3D: true,
    integerSamplers: true,
    comparisonSamplers: true,
    texelFetch: true,
    textureLod: true,
    textureGrad: true,
    textureSize: true,
    derivatives: true,
    vertexId: true,
    instanceId: true,
    uintLoops: true,
    structUniforms: true,
    genericTextureFunction: true,
    compute: false,
});

/**
 * 获取目标 GLSL 版本对应的能力表。
 *
 * @param version GLSL 版本（1 = ES1.00，2 = ES3.00）
 * @returns 能力表（只读）
 */
export function getGlslCapabilities(version: GLSLVersion): GlslCapabilities
{
    return version === 2 ? GLSL2_CAPABILITIES : GLSL1_CAPABILITIES;
}

/**
 * TSL GLSL 不支持某能力时抛出的显式错误（不静默生成错误代码）。
 */
export class GlslUnsupportedError extends Error
{
    readonly feature: string;
    readonly version: GLSLVersion;

    constructor(feature: string, version: GLSLVersion, detail?: string)
    {
        super(`[TSL] GLSL ES ${version === 2 ? '3.00' : '1.00'} 不支持能力 "${feature}"${detail ? `：${detail}` : ''}`);
        this.name = 'GlslUnsupportedError';
        this.feature = feature;
        this.version = version;
    }
}

/**
 * 当前构建的 GLSL 版本（未在 GLSL 构建上下文中时默认 1，与 toGLSL() 默认参数一致）。
 *
 * @returns GLSL 版本
 */
export function getCurrentGlslVersion(): GLSLVersion
{
    return (getBuildParam()?.version ?? 1) as GLSLVersion;
}

/**
 * 断言当前 GLSL 构建上下文支持某能力，不支持时抛出显式错误。
 *
 * @param feature 能力名（用于错误信息）
 * @param minVersion 最低支持的 GLSL 版本（1 或 2）
 * @param detail 错误补充说明
 */
export function requireGlslSupport(feature: string, minVersion: GLSLVersion = 1, detail?: string): void
{
    const buildParam = getBuildParam();
    // WGSL 构建期间部分表达式会为了运算符优先级调用 toGLSL()，此时不做 GLSL 能力限制
    if (buildParam && buildParam.language !== 'glsl')
    {
        return;
    }
    const version = (buildParam?.version ?? 1) as GLSLVersion;
    if (version < minVersion)
    {
        throw new GlslUnsupportedError(feature, version, detail ?? `需要 GLSL ES ${minVersion === 2 ? '3.00（WebGL2）' : '1.00'}`);
    }
}

/**
 * 断言某能力在 GLSL 中完全不可用（WebGPU 专属），任何 GLSL 版本都抛错。
 *
 * @param feature 能力名
 * @param detail 错误补充说明
 */
export function rejectGlslFeature(feature: string, detail?: string): never
{
    const buildParam = getBuildParam();
    // WGSL 构建期间部分表达式会为了运算符优先级调用 toGLSL()，此时不做 GLSL 能力限制
    if (buildParam && buildParam.language !== 'glsl')
    {
        return undefined as never;
    }
    throw new GlslUnsupportedError(feature, getCurrentGlslVersion(), detail ?? '该能力为 WebGPU 专属（compute / storage / atomics / barrier），GLSL 后端不支持');
}

/**
 * 默认片元输出变量名（GLSL ES 3.00 单输出）。
 *
 * 使用 `fragColor` 而非历史 `color`，避免与名为 `color` 的 varying 冲突。
 */
export const GLSL_FRAGMENT_OUTPUT_NAME = 'fragColor';

/**
 * 按依赖列表校验目标 GLSL 版本是否可用；遇到不支持的节点 / 类型时抛出显式错误。
 *
 * @param version 目标 GLSL 版本
 * @param dependencies 依赖分析结果（结构兼容 AnalyzedDependencies）
 * @param overrides 入口的 override 声明（GLSL 不支持 pipeline 常量）
 */
export function assertGlslDependenciesSupported(
    version: GLSLVersion,
    dependencies: {
        uniforms: Iterable<{ value?: { glslType?: string } }>;
        attributes: Iterable<{ value?: { glslType?: string } }>;
        varyings: Iterable<{ value?: { glslType?: string } }>;
        samplers: Iterable<unknown>;
        builtins: Iterable<{ builtinName?: string }>;
        storageBuffers: { size: number };
    },
    overrides?: Record<string, unknown>,
): void
{
    if (dependencies.storageBuffers && dependencies.storageBuffers.size > 0)
    {
        rejectGlslFeature('storageBuffer', 'GLSL 后端不支持 storage buffer / compute 数据读写');
    }

    if (overrides && Object.keys(overrides).length > 0)
    {
        rejectGlslFeature('override', 'GLSL 后端不支持 WebGPU pipeline override 常量（请在 GLSL 目标中避免使用）');
    }

    if (version === 1)
    {
        const isUnsupportedType = (glslType?: string): boolean =>
            !!glslType && /^(uint|uvec[234]|usampler|isampler|sampler2DArray|sampler3D|sampler2DShadow)/.test(glslType);
        for (const group of [dependencies.uniforms, dependencies.attributes, dependencies.varyings])
        {
            for (const item of group)
            {
                if (isUnsupportedType(item.value?.glslType))
                {
                    throw new GlslUnsupportedError('uint/texture arrays/3D/integer samplers', 1, `类型 ${item.value?.glslType} 需要 GLSL ES 3.00（WebGL2）`);
                }
            }
        }
        for (const builtin of dependencies.builtins)
        {
            if (builtin.builtinName === 'gl_VertexID' || builtin.builtinName === 'gl_InstanceID')
            {
                throw new GlslUnsupportedError(builtin.builtinName, 1, 'WebGL1 的 GLSL ES 1.00 不支持 gl_VertexID / gl_InstanceID（需 WebGL2 或扩展）');
            }
        }
    }
}

/**
 * 递归扫描依赖树，兜底拦截 WebGL1 不支持的 uint / uvec 表达式
 * （如循环 / 计算中直接使用 `uint(1)` 字面量，未出现在 uniform/attribute 类型里）。
 *
 * @param version 目标 GLSL 版本
 * @param roots 依赖根节点数组
 */
export function assertGlslDependencyTreeSupported(version: GLSLVersion, roots: readonly unknown[]): void
{
    if (version !== 1) return;

    const visited = new WeakSet<object>();
    const visit = (value: unknown): void =>
    {
        if (!value || typeof value !== 'object') return;
        const obj = value as Record<string, unknown>;
        if (visited.has(obj)) return;
        visited.add(obj);

        const glslType = obj.glslType;
        if (typeof glslType === 'string' && /^(uint|uvec[234]|usampler|isampler|sampler2DArray|sampler3D|sampler2DShadow)/.test(glslType))
        {
            throw new GlslUnsupportedError(glslType, 1, `WebGL1（GLSL ES 1.00）不支持类型 ${glslType}`);
        }

        const deps = obj.dependencies;
        if (Array.isArray(deps))
        {
            for (const dep of deps) visit(dep);
        }
    };

    for (const root of roots) visit(root);
}
