import { BufferBindingInfo, GLVertexAttributeTypes, RenderPipeline } from '@feng3d/render-api';
import { getWebGLUniformType, GLUniformBufferType, GLUniformType, isWebGLUniformTextureType } from '../const/GLUniformType';
import { TransformFeedbackPipeline, TransformFeedbackVaryings } from '@feng3d/render-api';
import { isWebGL2Context } from '../data/Capabilities';

/** 着色器阶段上的 GLSL 变体字段（@feng3d/render-api / @feng3d/webgpu 的 RenderPipeline 兼容形状）。 */
export interface GLSLStageState
{
    readonly glsl?: string;
    readonly glsl1?: string;
    readonly glslLegacy?: string;
    readonly code?: string;
    readonly wgsl?: string;
}

/** TSL 统一布局提示（仅使用 uniform 的 structName → instanceName 映射做 UBO 绑定键解析）。 */
export interface TslLayoutHint
{
    readonly uniforms?: readonly { readonly name?: string; readonly structName?: string; readonly blockNames?: readonly string[]; }[];
}

declare global
{
    export interface WebGLProgram
    {
        vertex: string;
        fragment: string;
        /**
         * 属性信息列表
         */
        attributes: GLAttributeInfo[];
        /**
         * uniform信息列表
         */
        uniforms: GLUniformInfo[];

        /**
         * 统一变量块信息列表。
         *
         * 仅 WebGL2 中存在。
         */
        uniformBlocks: UniformBlockInfo[];
    }
}

export interface GLAttributeInfo
{
    /**
     * 名称。
     */
    name: string;

    /**
     * 顶点尺寸。
     */
    size: number;

    /**
     * 属性缓冲数据类型
     */
    type?: GLVertexAttributeTypes;

    /**
     * 属性地址
     */
    location: number;
}

/**
 * 按上下文能力选择某阶段的主用 / 回退 GLSL 源码。
 *
 * - WebGL2：优先 `glsl`（TSL 生成 ES3.00），其次 `code`；`glslLegacy` 为编译失败时的显式回退；
 * - WebGL1：仅使用 `glsl1`（TSL 生成的 ES1.00 能力子集）或调用方直接提供的 `code`；
 *   若仅提供 ES3.00 的 `glsl`，明确报错（不静默降级/编译错误代码）。
 *
 * @param gl WebGL 上下文
 * @param stage 阶段名（用于错误消息）
 * @param state 阶段着色器状态
 * @returns 主用 / 回退源码及缓存键片段
 */
export function selectStageSource(gl: WebGLRenderingContext, stage: 'vertex' | 'fragment', state: GLSLStageState | undefined): { primary: string; fallback?: string; key: string }
{
    const isWebGL2 = isWebGL2Context(gl);

    if (!state)
    {
        return { primary: '', fallback: undefined, key: '' };
    }

    if (isWebGL2)
    {
        const primary = state.glsl || state.code;
        if (!primary)
        {
            throw new Error(`[WebGL2] ${stage} 着色器缺少 GLSL ES 3.00 代码（glsl / code）；WebGL 后端不支持直接使用 ${state.wgsl ? 'WGSL' : '空'} 着色器。`);
        }
        const legacy = state.glslLegacy;
        const fallback = legacy && legacy !== primary ? legacy : undefined;

        return { primary, fallback, key: `${primary}\n[legacy]${fallback ?? ''}` };
    }

    // WebGL1（GLSL ES 1.00 能力子集）
    const primary = state.glsl1 || (!state.glsl ? state.code : undefined);
    if (!primary)
    {
        throw new Error(`[WebGL1] ${stage} 着色器缺少 GLSL ES 1.00（glsl1）能力子集代码；该材质/着色器不支持 WebGL1，请改用 WebGL2 或降级材质。`);
    }

    return { primary, fallback: undefined, key: `webgl1\n${primary}` };
}

function defaultFragmentSource(gl: WebGLRenderingContext): string
{
    return isWebGL2Context(gl)
        ? `#version 300 es
precision highp float;
precision highp int;

void main()
{
}
`
        : `precision highp float;

void main()
{
}
`;
}

/**
 * 激活渲染程序
 */
export function getGLProgram(gl: WebGLRenderingContext, material: RenderPipeline | TransformFeedbackPipeline)
{
    const vertexState = material.vertex as unknown as GLSLStageState;
    const fragmentState = (material as RenderPipeline).fragment as unknown as GLSLStageState | undefined;

    const vertexSel = selectStageSource(gl, 'vertex', vertexState);
    let fragmentSel: { primary: string; fallback?: string; key: string };
    if (fragmentState)
    {
        fragmentSel = selectStageSource(gl, 'fragment', fragmentState);
    }
    else
    {
        const src = defaultFragmentSource(gl);
        fragmentSel = { primary: src, fallback: undefined, key: src };
    }

    const transformFeedbackVaryings = (material as TransformFeedbackPipeline).transformFeedbackVaryings;
    const layoutHint = (material as unknown as { tslLayout?: TslLayoutHint }).tslLayout;
    const degradations = (material as unknown as { tslDegradations?: readonly string[] }).tslDegradations;
    const shaderKey = `---vertexShader---\n${vertexSel.key}\n---fragment---\n${fragmentSel.key}\n---feedback---${transformFeedbackVaryings?.varyings.toString()} ${transformFeedbackVaryings?.bufferMode}`;
    let result = gl._programs[shaderKey];

    if (result) return result;

    if (!isWebGL2Context(gl) && degradations && degradations.length > 0)
    {
        console.warn(`[WebGL1] 使用 GLSL ES 1.00 能力子集，已显式降级省略特性：${degradations.join(', ')}（WebGL2/WebGPU 支持完整特性）`);
    }

    try
    {
        result = getWebGLProgram(gl, vertexSel.primary, fragmentSel.primary, transformFeedbackVaryings, layoutHint);
    }
    catch (primaryError)
    {
        const canFallback = isWebGL2Context(gl) && (vertexSel.fallback !== undefined || fragmentSel.fallback !== undefined);
        if (!canFallback)
        {
            throw primaryError;
        }

        const fallbackVertex = vertexSel.fallback ?? vertexSel.primary;
        const fallbackFragment = fragmentSel.fallback ?? fragmentSel.primary;
        console.warn(`[WebGL] TSL 生成 GLSL 编译/链接失败，显式回退到历史手写 GLSL：${errorMessage(primaryError)}`);
        try
        {
            // 回退路径为历史手写 GLSL（块名与实例名约定不同），不再套用 TSL 布局提示
            result = getWebGLProgram(gl, fallbackVertex, fallbackFragment, transformFeedbackVaryings, undefined);
        }
        catch (fallbackError)
        {
            throw new Error(`${errorMessage(primaryError)}\n[WebGL] 回退历史手写 GLSL 也失败：${errorMessage(fallbackError)}`);
        }
    }

    gl._programs[shaderKey] = result;

    return result;
}

function errorMessage(error: unknown): string
{
    return error instanceof Error ? error.message : String(error);
}

export function deleteProgram(gl: WebGLRenderingContext, material: RenderPipeline)
{
    const vertexState = material.vertex as unknown as GLSLStageState;
    const fragmentState = (material as RenderPipeline).fragment as unknown as GLSLStageState | undefined;
    const vertexSel = selectStageSource(gl, 'vertex', vertexState);
    const fragmentSel = fragmentState ? selectStageSource(gl, 'fragment', fragmentState) : { key: defaultFragmentSource(gl) };
    const transformFeedbackVaryings = (material as TransformFeedbackPipeline).transformFeedbackVaryings;
    const shaderKey = `---vertexShader---\n${vertexSel.key}\n---fragment---\n${fragmentSel.key}\n---feedback---${transformFeedbackVaryings?.varyings.toString()} ${transformFeedbackVaryings?.bufferMode}`;
    const result = gl._programs[shaderKey];

    if (result)
    {
        delete gl._programs[shaderKey];
        gl.deleteProgram(result);
    }
}

function getWebGLProgram(gl: WebGLRenderingContext, vshader: string, fshader: string, transformFeedbackVaryings: TransformFeedbackVaryings, layoutHint?: TslLayoutHint)
{
    // 编译顶点着色器
    const vertexShader = getWebGLShader(gl, 'VERTEX_SHADER', vshader);

    // 编译片段着色器
    const fragmentShader = getWebGLShader(gl, 'FRAGMENT_SHADER', fshader);

    // 创建着色器程序
    const program = createLinkProgram(gl, vertexShader, fragmentShader, transformFeedbackVaryings);

    // 获取属性信息
    const numAttributes = gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES);
    const attributes: GLAttributeInfo[] = [];

    for (let i = 0; i < numAttributes; i++)
    {
        const activeInfo = gl.getActiveAttrib(program, i);
        const { name, size, type } = activeInfo;
        const location = gl.getAttribLocation(program, name);
        const typeString = getGLAttributeType(type as any);

        attributes.push({ name, size, type: typeString, location });
    }
    // 获取uniform信息
    const numUniforms = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    const uniforms: GLUniformInfo[] = [];
    let textureID = 0;

    for (let i = 0; i < numUniforms; i++)
    {
        const activeInfo = gl.getActiveUniform(program, i);
        const { name, size, type } = activeInfo;
        const typeString = getWebGLUniformType(type);
        const isTexture = isWebGLUniformTextureType(typeString);

        const reg = /(\w+)/g;

        const names = [name];

        if (size > 1)
        {
            console.assert(name.substring(name.length - 3) === '[0]');
            const baseName = name.substring(0, name.length - 3);

            for (let j = 1; j < size; j++)
            {
                names[j] = `${baseName}[${j}]`;
            }
        }

        const items: UniformItemInfo[] = [];

        for (let j = 0; j < names.length; j++)
        {
            const name = names[j];
            let result: RegExpExecArray = reg.exec(name);
            const paths: string[] = [];

            while (result)
            {
                paths.push(result[1]);
                result = reg.exec(name);
            }
            const location = gl.getUniformLocation(program, name);

            if (isTexture)
            {
                items.push({ location, paths, textureID });
                textureID++;
            }
            else
            {
                items.push({ location, paths, textureID: -1 });
            }
        }
        uniforms[i] = { name, type: typeString, isTexture, items };
    }
    if (isWebGL2Context(gl))
    {
        const gl2 = gl as WebGL2RenderingContext;
        const numUniformBlocks = gl2.getProgramParameter(program, gl2.ACTIVE_UNIFORM_BLOCKS);
        const uniformBlockActiveInfos = new Array(numUniformBlocks).fill(0).map((v, i) =>
        {
            //
            gl2.uniformBlockBinding(program, i, i);
            // 获取包含的统一变量列表。
            const uniformIndices: Uint32Array = gl2.getActiveUniformBlockParameter(program, i, gl2.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES);
            const uniformList: GLUniformInfo[] = [];

            for (let i = 0; i < uniformIndices.length; i++)
            {
                const unifrom = uniforms[uniformIndices[i]];

                unifrom.inBlock = true;
                uniformList.push(unifrom);
            }
            const name = gl2.getActiveUniformBlockName(program, i);
            // 活动 uniform 名称形如 `<blockName>.<member>`，优先从 TSL 统一布局取出 uniform 实例名
            // （TSL 的 struct 名与 uniform 实例名不同：StandardUniforms → material_uniforms）。
            const layoutUniform = layoutHint?.uniforms?.find((u) => u.structName === name || u.blockNames?.includes(name));
            const firstUniformName = uniformList[0]?.name ?? '';
            const instanceName = layoutUniform?.name
                ?? (firstUniformName.includes('.') ? firstUniformName.substring(0, firstUniformName.indexOf('.')) : name);
            //
            const info: UniformBlockInfo = {
                name,
                instanceName,
                index: i,
                dataSize: gl2.getActiveUniformBlockParameter(program, i, gl2.UNIFORM_BLOCK_DATA_SIZE),
                uniforms: uniformList,
                bufferBindingInfo: undefined,
            };

            //
            info.bufferBindingInfo = getBufferBindingInfo(info);

            return info;
        });

        program.uniformBlocks = uniformBlockActiveInfos;
    }

    //
    program.vertex = vshader;
    program.fragment = fshader;
    program.attributes = attributes;
    program.uniforms = uniforms;

    return program;
}

/**
 * 统一变量块信息。
 */
export interface UniformBlockInfo
{
    /**
     * 块名称。
     */
    name: string;

    /**
     * uniform 实例名（bindingResources 的键名，如 `material_uniforms` / `transform`）。
     */
    instanceName?: string;

    /**
     * 绑定位置。
     */
    index: number;

    /**
     * 数据尺寸。
     */
    dataSize: number;

    /**
     * 包含的统一变量列表。
     */
    uniforms: GLUniformInfo[];

    /**
     * 缓冲区绑定信息。
     */
    bufferBindingInfo: BufferBindingInfo;
}

/**
 * 编译着色器代码
 *
 * @param type 着色器类型
 * @param code 着色器代码
 * @return 编译后的着色器对象
 */
function getWebGLShader(gl: WebGLRenderingContext, type: ShaderType, code: string)
{
    let shader = gl._shaders[code];

    if (shader) return shader;

    shader = gl.createShader(gl[type]);
    gl._shaders[code] = shader;

    gl.shaderSource(shader, code);
    gl.compileShader(shader);

    // 检查编译结果
    const compiled = gl.getShaderParameter(shader, gl.COMPILE_STATUS);

    if (!compiled)
    {
        const error = gl.getShaderInfoLog(shader);
        const version = isWebGL2Context(gl) ? 'WebGL2/GLSL ES 3.00' : 'WebGL1/GLSL ES 1.00';

        gl.deleteShader(shader);
        delete gl._shaders[code];
        throw new Error(`[${version}] 编译 ${type === 'VERTEX_SHADER' ? '顶点' : '片段'}着色器失败：${error}`);
    }

    return shader;
}

function createLinkProgram(gl: WebGLRenderingContext, vertexShader: WebGLShader, fragmentShader: WebGLShader, transformFeedbackVaryings: TransformFeedbackVaryings)
{
    // 创建程序对象
    const program = gl.createProgram();

    // 添加着色器
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);

    if (transformFeedbackVaryings)
    {
        if (isWebGL2Context(gl))
        {
            gl.transformFeedbackVaryings(program, transformFeedbackVaryings.varyings, gl[transformFeedbackVaryings.bufferMode]);
        }
        else
        {
            console.error(`WebGL1 不支持 transformFeedbackVaryings 功能！`);
        }
    }

    // 链接程序
    gl.linkProgram(program);

    // 检查结果
    const linked = gl.getProgramParameter(program, gl.LINK_STATUS);

    if (!linked)
    {
        const error = gl.getProgramInfoLog(program);

        gl.deleteProgram(program);
        throw new Error(`[WebGL] 链接着色器程序失败：${error}`);
    }

    return program;
}

/**
 * Shader type.
 *
 * Either a gl.FRAGMENT_SHADER or a gl.VERTEX_SHADER.
 */
export type ShaderType = 'FRAGMENT_SHADER' | 'VERTEX_SHADER';

function getBufferBindingInfo(uniformBlock: UniformBlockInfo): BufferBindingInfo
{
    const size = uniformBlock.dataSize;
    //
    let currentSize = 0;
    let structName: string;

    const items: { paths: string[], offset: number, size: number, Cls: Float32ArrayConstructor | Int32ArrayConstructor | Uint32ArrayConstructor }[] = [];

    uniformBlock.uniforms.forEach((uniformInfo) =>
    {
        const uniformBufferType = uniformInfo.type as GLUniformBufferType;
        const alignSize = uniformBufferTypeAlignSizeMap[uniformBufferType];

        console.assert(!!alignSize, `没有找到 ${uniformBufferType} 统一缓冲类型对应的对齐与尺寸。`);

        //
        const currentstructName = uniformInfo.name.substring(0, uniformInfo.name.lastIndexOf('.'));

        if (structName !== currentstructName)
        {
            currentSize = roundUp(16, currentSize); // 结构体之间对齐
            structName = currentstructName;
        }

        //
        uniformInfo.items.forEach((itemInfo) =>
        {
            currentSize = roundUp(alignSize.align, currentSize); // 结构体成员对齐
            const itemInfoOffset = currentSize;
            const itemInfoSize = alignSize.size;

            //
            currentSize += alignSize.size;
            const Cls = alignSize.clsType;
            //
            const paths = itemInfo.paths.slice(1);

            //
            items.push({ paths, offset: itemInfoOffset, size: itemInfoSize, Cls });
        });
    });
    // 以 GL 实际统一块数据尺寸为准（ANGLE 不把末尾补齐到 16 字节），并与已算出的成员末尾取较大值
    const finalSize = Math.max(size, currentSize);

    const bufferBindingInfo: BufferBindingInfo = {
        size: finalSize,
        items,
    };

    return bufferBindingInfo;
}

function roundUp(k: number, n: number): number
{
    return Math.ceil(n / k) * k;
}

/**
 *
 * @see https://github.com/brendan-duncan/wgsl_reflect/blob/main/src/wgsl_reflect.ts#L1206
 * @see https://www.orillusion.com/zh/wgsl.html#memory-layouts
 */
const uniformBufferTypeAlignSizeMap: {
    [key: string]: {
        align: number,
        size: number,
        clsType: Float32ArrayConstructor | Int32ArrayConstructor | Uint32ArrayConstructor,
    }
} = {
    FLOAT: { align: 4, size: 4, clsType: Float32Array },
    FLOAT_VEC2: { align: 8, size: 8, clsType: Float32Array },
    FLOAT_VEC3: { align: 16, size: 12, clsType: Float32Array },
    FLOAT_VEC4: { align: 16, size: 16, clsType: Float32Array },
    INT: { align: 4, size: 4, clsType: Int32Array },
    INT_VEC2: { align: 8, size: 8, clsType: Int32Array },
    INT_VEC3: { align: 16, size: 12, clsType: Int32Array },
    INT_VEC4: { align: 16, size: 16, clsType: Int32Array },
    BOOL: { align: 4, size: 4, clsType: Int32Array },
    BOOL_VEC2: { align: 8, size: 8, clsType: Int32Array },
    BOOL_VEC3: { align: 16, size: 12, clsType: Int32Array },
    BOOL_VEC4: { align: 16, size: 16, clsType: Int32Array },
    FLOAT_MAT2: { align: 8, size: 16, clsType: Float32Array },
    FLOAT_MAT3: { align: 16, size: 48, clsType: Float32Array },
    FLOAT_MAT4: { align: 16, size: 64, clsType: Float32Array },
    UNSIGNED_INT: { align: 4, size: 4, clsType: Uint32Array },
    UNSIGNED_INT_VEC2: { align: 8, size: 8, clsType: Uint32Array },
    UNSIGNED_INT_VEC3: { align: 16, size: 12, clsType: Uint32Array },
    UNSIGNED_INT_VEC4: { align: 16, size: 16, clsType: Uint32Array },
    FLOAT_MAT2x3: { align: 16, size: 32, clsType: Float32Array },
    FLOAT_MAT2x4: { align: 16, size: 32, clsType: Float32Array },
    FLOAT_MAT3x2: { align: 8, size: 24, clsType: Float32Array },
    FLOAT_MAT3x4: { align: 16, size: 48, clsType: Float32Array },
    FLOAT_MAT4x2: { align: 8, size: 32, clsType: Float32Array },
    FLOAT_MAT4x3: { align: 16, size: 64, clsType: Float32Array },
};

/**
 * WebGL统一变量
 */
export interface GLUniformInfo
{
    /**
     * 名称。
     */
    name: string;

    type: GLUniformType;

    /**
     * 是否纹理。
     */
    isTexture: boolean;

    /**
     * 子项信息列表。
     */
    items: UniformItemInfo[]

    /**
     * 是否在Block中。
     */
    inBlock?: boolean;
}

/**
 * WebGL统一变量
 */
export interface UniformItemInfo
{
    /**
     * uniform地址
     */
    location: WebGLUniformLocation;

    /**
     * texture索引
     */
    textureID: number;

    /**
     * Uniform数组索引，当Uniform数据为数组数据时生效
     */
    paths: string[];
}

/**
 * WebGL 属性类型。
 */
export type GLAttributeType = 'FLOAT' | 'BYTE' | 'SHORT' | 'UNSIGNED_BYTE' | 'UNSIGNED_SHORT' | 'HALF_FLOAT' | 'INT' | 'UNSIGNED_INT';

/**
 * 获取顶点数据类型名称。
 *
 * @param gl
 * @param value
 */
export function getGLAttributeType(value: keyof typeof webglAttributeValueType): GLAttributeType
{
    return webglAttributeValueType[value];
}

const webglAttributeValueType = Object.freeze({ 5120: 'BYTE', 5121: 'UNSIGNED_BYTE', 5122: 'SHORT', 5123: 'UNSIGNED_SHORT', 5124: 'INT', 5125: 'UNSIGNED_INT', 5126: 'FLOAT', 5131: 'HALF_FLOAT' });
