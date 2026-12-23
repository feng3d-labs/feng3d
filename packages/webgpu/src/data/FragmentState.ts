import { ColorTargetState } from './ColorTargetState';

/**
 * 片段着色器阶段描述。
 *
 * {@link GPUFragmentState}
 */
export interface FragmentState
{
    /**
     * 着色器代码。
     */
    readonly code?: string;

    /**
     * GLSL着色器代码。适用于WebGL（@feng3d/webgl 优先读取 glsl，其次 code）。
     */
    readonly glsl?: string;

    /**
     * GLSL ES 1.00（WebGL1 能力子集）着色器代码。WebGL1 上下文优先读取该字段。
     */
    readonly glsl1?: string;

    /**
     * 历史手写 GLSL ES 3.00 回退代码。WebGL2 编译 glsl 失败时显式告警并回退到此字段。
     */
    readonly glslLegacy?: string;

    /**
     * WGSL着色器代码。适用于WebGPU。
     */
    readonly wgsl?: string;

    /**
     * 入口函数名称。
     */
    readonly entryPoint?: string;

    /**
     * Specifies the values of pipeline-overridable constants in the shader module.
     */
    readonly constants?: Readonly<Record<string, GPUPipelineConstantValue>>;

    /**
     * A list of {@link GPUColorTargetState} defining the formats and behaviors of the color targets
     * this pipeline writes to.
     *
     * 定义了该管道写入的颜色目标的格式和行为。
     */
    readonly targets?: readonly ColorTargetState[];
}
