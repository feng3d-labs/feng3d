/**
 * WebGL 能力标志（WebGL1 / WebGL2 能力分层）。
 *
 * 与 `@feng3d/tsl` 的 `GlslCapabilities` 对齐：TSL 按此表生成/裁剪目标代码，
 * 运行时由 @feng3d/webgl 按实际上下文选择 glsl（WebGL2 ES3.00）或 glsl1（WebGL1 ES1.00 子集）。
 */
export interface WebGLCapabilities
{
    /** 实际 WebGL 版本（1 = WebGL1，2 = WebGL2）。 */
    readonly webglVersion: 1 | 2;
    /** 对应 GLSL 版本（1 = ES1.00，2 = ES3.00）。 */
    readonly glslVersion: 1 | 2;
    /** 是否支持 Uniform Block（UBO）。 */
    readonly uniformBuffers: boolean;
    /** 是否支持显式 attribute location（`layout(location = n)`）。 */
    readonly explicitAttributeLocations: boolean;
    /** 是否支持 uint / uvec 类型。 */
    readonly uintTypes: boolean;
    /** 是否支持整数纹理采样器（usampler2D / isampler2D）。 */
    readonly integerSamplers: boolean;
    /** 是否支持纹理数组（sampler2DArray）。 */
    readonly textureArrays: boolean;
    /** 是否支持 3D 纹理（sampler3D）。 */
    readonly texture3D: boolean;
    /** 是否支持阴影比较采样器（sampler2DShadow / compare mode）。 */
    readonly comparisonSamplers: boolean;
    /** 是否支持 texelFetch。 */
    readonly texelFetch: boolean;
    /** 是否支持显式 LOD 采样（textureLod）。 */
    readonly textureLod: boolean;
    /** 是否支持 textureSize。 */
    readonly textureSize: boolean;
    /** 是否支持 dFdx / dFdy（WebGL1 仅扩展可用，默认能力分层不启用）。 */
    readonly derivatives: boolean;
    /** 是否支持 gl_VertexID。 */
    readonly vertexId: boolean;
    /** 是否支持 gl_InstanceID / 实例化数组。 */
    readonly instancedArrays: boolean;
    /** 是否支持 VAO。 */
    readonly vertexArrayObject: boolean;
    /** 是否支持 uint 循环变量（u32 动态循环）。 */
    readonly uintLoops: boolean;
    /** 是否支持 compute / storage buffer / atomics / indirect（WebGL 恒为 false）。 */
    readonly compute: boolean;
    /** 是否支持绘制阴影贴图（比较采样器 + 深度纹理格式；WebGL2 支持）。 */
    readonly shadowMap: boolean;
    /** 是否支持 PBR 金属-粗糙度光照（WebGL1 为简化方向光子集，WebGL2 完整）。 */
    readonly pbr: boolean;
    /** 是否支持点光源 / 聚光灯数组（WebGL2 支持，WebGL1 子集不支持）。 */
    readonly pointSpotLights: boolean;
    /** 是否支持环境立方体贴图（WebGL2 支持；WebGL1 材质子集未启用）。 */
    readonly envMap: boolean;
}

/**
 * 判断是否为 WebGL2 上下文（兼容无 WebGL2RenderingContext 全局的环境）。
 *
 * @param gl WebGL 上下文
 * @returns 是否 WebGL2
 */
export function isWebGL2Context(gl: WebGLRenderingContext | WebGL2RenderingContext): gl is WebGL2RenderingContext
{
    return typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
}

/**
 * 探测 WebGL 上下文能力（显式能力分层；WebGL1 不强行模拟 WebGL2 专属能力）。
 *
 * @param gl WebGL 上下文
 * @returns 能力标志快照
 */
export function detectWebGLCapabilities(gl: WebGLRenderingContext | WebGL2RenderingContext): WebGLCapabilities
{
    const isWebGL2 = isWebGL2Context(gl);
    const hasVAOExtension = !!gl.getExtension('OES_vertex_array_object');
    const hasInstancedExtension = !!gl.getExtension('ANGLE_instanced_arrays');

    if (isWebGL2)
    {
        return {
            webglVersion: 2,
            glslVersion: 2,
            uniformBuffers: true,
            explicitAttributeLocations: true,
            uintTypes: true,
            integerSamplers: true,
            textureArrays: true,
            texture3D: true,
            comparisonSamplers: true,
            texelFetch: true,
            textureLod: true,
            textureSize: true,
            derivatives: true,
            vertexId: true,
            instancedArrays: true,
            vertexArrayObject: true,
            uintLoops: true,
            compute: false,
            shadowMap: true,
            pbr: true,
            pointSpotLights: true,
            envMap: true,
        };
    }

    return {
        webglVersion: 1,
        glslVersion: 1,
        uniformBuffers: false,
        explicitAttributeLocations: false,
        uintTypes: false,
        integerSamplers: false,
        textureArrays: false,
        texture3D: false,
        comparisonSamplers: false,
        texelFetch: false,
        textureLod: false,
        textureSize: false,
        derivatives: false,
        vertexId: false,
        instancedArrays: hasInstancedExtension,
        vertexArrayObject: hasVAOExtension,
        uintLoops: false,
        compute: false,
        shadowMap: false,
        pbr: true,
        pointSpotLights: false,
        envMap: false,
    };
}
