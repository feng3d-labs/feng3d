/**
 * @feng3d/webgl 公共类型声明（消费方 strict 类型检查入口）。
 *
 * 运行时与内部实现仍由 src/index.ts 提供（源码发布）；该声明文件仅描述对外 API 形状，
 * 避免上游还原的 WebGL1/2 数据驱动渲染器源码在消费方的 strictNullChecks 上下文里被展开检查。
 * 内部类型与能力标志与 src/data/Capabilities.ts 保持同步；如新增公共导出，请同步补充本文件。
 */
export interface WebGLCapabilities
{
    readonly webglVersion: 1 | 2;
    readonly glslVersion: 1 | 2;
    readonly uniformBuffers: boolean;
    readonly explicitAttributeLocations: boolean;
    readonly uintTypes: boolean;
    readonly integerSamplers: boolean;
    readonly textureArrays: boolean;
    readonly texture3D: boolean;
    readonly comparisonSamplers: boolean;
    readonly texelFetch: boolean;
    readonly textureLod: boolean;
    readonly textureSize: boolean;
    readonly derivatives: boolean;
    readonly vertexId: boolean;
    readonly instancedArrays: boolean;
    readonly vertexArrayObject: boolean;
    readonly uintLoops: boolean;
    readonly compute: boolean;
    readonly shadowMap: boolean;
    readonly pbr: boolean;
    readonly pointSpotLights: boolean;
    readonly envMap: boolean;
}

export declare function isWebGL2Context(gl: WebGLRenderingContext | WebGL2RenderingContext): gl is WebGL2RenderingContext;

export declare function detectWebGLCapabilities(gl: WebGLRenderingContext | WebGL2RenderingContext): WebGLCapabilities;

export declare class WebGL
{
    constructor(canvasContext?: {
        readonly canvasId?: string | HTMLCanvasElement;
        readonly webGLcontextId?: 'webgl' | 'webgl2';
        readonly webGLContextAttributes?: WebGLContextAttributes;
    });

    readonly gl: WebGLRenderingContext;
    readonly webglVersion: 1 | 2;
    readonly glslVersion: 1 | 2;
    readonly capabilities: WebGLCapabilities;

    init?(): Promise<this>;
    submit(submit: unknown): void;
    destroy(): void;
}
