import type { WebGLCapabilities } from '@feng3d/webgl';

/**
 * 着色语言 / 后端类型。
 */
export type RenderBackendCapabilityKind = 'webgpu' | 'webgl2' | 'webgl1';

/**
 * 着色语言类型。
 */
export type ShadingLanguage = 'wgsl' | 'glsl-es3' | 'glsl-es1';

/**
 * 统一渲染能力矩阵（WebGPU / WebGL2 / WebGL1 支持项、降级、明确不支持项）。
 *
 * 与 `@feng3d/tsl` 的 `GlslCapabilities`、`@feng3d/webgl` 的 `WebGLCapabilities` 对齐。
 */
export interface RenderCapabilities
{
    /** 后端类型。 */
    readonly backend: RenderBackendCapabilityKind;
    /** 主用着色语言。 */
    readonly shadingLanguage: ShadingLanguage;
    /** 是否支持 WGSL。 */
    readonly wgsl: boolean;
    /** 是否支持 GLSL ES 3.00（WebGL2）。 */
    readonly glslEs3: boolean;
    /** 是否支持 GLSL ES 1.00（WebGL1 能力子集）。 */
    readonly glslEs1: boolean;
    /** 是否支持 compute 着色器。 */
    readonly compute: boolean;
    /** 是否支持 storage buffer。 */
    readonly storageBuffers: boolean;
    /** 是否支持原子操作。 */
    readonly atomics: boolean;
    /** 是否支持 indirect draw / dispatch。 */
    readonly indirectDraw: boolean;
    /** 是否支持 transform feedback。 */
    readonly transformFeedback: boolean;
    /** 是否支持 Uniform Block（UBO）。 */
    readonly uniformBlocks: boolean;
    /** 是否支持无符号整数类型 / u32 循环。 */
    readonly uintTypes: boolean;
    /** 是否支持纹理数组。 */
    readonly textureArrays: boolean;
    /** 是否支持 3D 纹理。 */
    readonly texture3D: boolean;
    /** 是否支持整数纹理采样器。 */
    readonly integerSamplers: boolean;
    /** 是否支持阴影比较采样器。 */
    readonly comparisonSamplers: boolean;
    /** 是否支持 gl_VertexID。 */
    readonly vertexId: boolean;
    /** 是否支持实例化绘制。 */
    readonly instancedArrays: boolean;
    /** 是否支持阴影贴图采样。 */
    readonly shadowMap: boolean;
    /** 是否支持点光源 / 聚光灯数组。 */
    readonly pointSpotLights: boolean;
    /** 是否支持环境立方体贴图。 */
    readonly envMap: boolean;
    /** 是否支持 PBR 金属-粗糙度光照（WebGL1 为方向光子集）。 */
    readonly pbr: boolean;
    /** 是否启用 ForwardBatch 合批（仅 WebGPU）。 */
    readonly forwardBatch: boolean;
}

/**
 * WebGPU 后端能力矩阵（完整能力）。
 */
export const WEBGPU_RENDER_CAPABILITIES: RenderCapabilities = Object.freeze({
    backend: 'webgpu',
    shadingLanguage: 'wgsl',
    wgsl: true,
    glslEs3: false,
    glslEs1: false,
    compute: true,
    storageBuffers: true,
    atomics: true,
    indirectDraw: true,
    // WebGPU API 没有 transform feedback（该能力仅 WebGL2 提供）；WebGPU 用 storage buffer / compute 替代
    transformFeedback: false,
    uniformBlocks: true,
    uintTypes: true,
    textureArrays: true,
    texture3D: true,
    integerSamplers: true,
    comparisonSamplers: true,
    vertexId: true,
    instancedArrays: true,
    shadowMap: true,
    pointSpotLights: true,
    envMap: true,
    pbr: true,
    forwardBatch: true,
});

/**
 * 获取 WebGPU 后端能力矩阵。
 *
 * @returns 能力矩阵
 */
export function getWebGPURenderCapabilities(): RenderCapabilities
{
    return WEBGPU_RENDER_CAPABILITIES;
}

/**
 * 由 WebGL 能力探测结果生成统一渲染能力矩阵。
 *
 * @param caps WebGL 能力标志
 * @returns 能力矩阵
 */
export function getWebGLRenderCapabilities(caps: WebGLCapabilities): RenderCapabilities
{
    if (caps.webglVersion === 2)
    {
        return {
            backend: 'webgl2',
            shadingLanguage: 'glsl-es3',
            wgsl: false,
            glslEs3: true,
            glslEs1: true,
            compute: false,
            storageBuffers: false,
            atomics: false,
            indirectDraw: false,
            transformFeedback: true,
            uniformBlocks: caps.uniformBuffers,
            uintTypes: caps.uintTypes,
            textureArrays: caps.textureArrays,
            texture3D: caps.texture3D,
            integerSamplers: caps.integerSamplers,
            comparisonSamplers: caps.comparisonSamplers,
            vertexId: caps.vertexId,
            instancedArrays: caps.instancedArrays,
            shadowMap: caps.shadowMap,
            pointSpotLights: caps.pointSpotLights,
            envMap: caps.envMap,
            pbr: caps.pbr,
            forwardBatch: false,
        };
    }

    return {
        backend: 'webgl1',
        shadingLanguage: 'glsl-es1',
        wgsl: false,
        glslEs3: false,
        glslEs1: true,
        compute: false,
        storageBuffers: false,
        atomics: false,
        indirectDraw: false,
        transformFeedback: false,
        uniformBlocks: false,
        uintTypes: false,
        textureArrays: false,
        texture3D: false,
        integerSamplers: false,
        comparisonSamplers: false,
        vertexId: false,
        instancedArrays: caps.instancedArrays,
        shadowMap: false,
        pointSpotLights: false,
        envMap: false,
        pbr: caps.pbr,
        forwardBatch: false,
    };
}
