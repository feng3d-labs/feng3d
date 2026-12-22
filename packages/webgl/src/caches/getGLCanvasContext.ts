import { Buffer, CanvasContext, ChainMap, IndicesDataTypes, RenderPassDescriptor, RenderPipeline, Sampler, Texture, VertexAttributes } from '@feng3d/render-api';
import { defaultWebGLContextAttributes } from '../data/polyfills/CanvasContext';
import { Renderbuffer } from '../data/Renderbuffer';
import { TransformFeedback } from '@feng3d/render-api';
import { Capabilities } from './Capabilities';

declare global
{
    interface WebGLRenderingContext
    {
        _capabilities: Capabilities;
        //
        _bufferMap: WeakMap<Buffer, WebGLBuffer>
        _textures: WeakMap<Texture, WebGLTexture>
        _renderbuffers: WeakMap<Renderbuffer, WebGLRenderbuffer>;
        _framebuffers: WeakMap<RenderPassDescriptor, WebGLFramebuffer>;
        _vertexArrays: ChainMap<[RenderPipeline, VertexAttributes, IndicesDataTypes], WebGLVertexArrayObject>;
        _samplers: WeakMap<Sampler, WebGLSampler>;
        _transforms: WeakMap<TransformFeedback, WebGLTransformFeedback>;
        _programs: { [key: string]: WebGLProgram }
        _shaders: { [key: string]: WebGLShader }
    }
}

/**
 * 获取WebGL上下文。
 *
 * @param canvasContext
 * @returns
 */
export function getGLCanvasContext(canvasContext: CanvasContext)
{
    if (!canvasContext) throw new Error('WebGL 渲染器缺少 canvasContext 参数');
    let gl: WebGLRenderingContext = canvasContext['_gl'];

    if (gl) return gl;

    const canvas = typeof canvasContext.canvasId === 'string'
        ? (typeof document !== 'undefined' ? document.getElementById(canvasContext.canvasId) as HTMLCanvasElement : null)
        : canvasContext.canvasId;

    if (!canvas || !(canvas as HTMLCanvasElement).getContext) throw new Error('WebGL 渲染器无法解析画布元素');

    gl = canvasContext['_gl'] = getWebGLContext(canvas, canvasContext);

    canvasContext.webGLContextAttributes;
    //
    gl._capabilities = new Capabilities(gl);

    gl._bufferMap = new WeakMap();
    gl._textures = new WeakMap();
    gl._renderbuffers = new WeakMap();
    gl._framebuffers = new WeakMap();
    gl._vertexArrays = new ChainMap();
    gl._samplers = new WeakMap();
    gl._transforms = new WeakMap();
    gl._programs = {};
    gl._shaders = {};
    (gl as unknown as { _glCleanups?: (() => void)[] })._glCleanups = [];

    //
    canvas.addEventListener('webglcontextlost', _onContextLost, false);
    canvas.addEventListener('webglcontextrestored', _onContextRestore, false);
    canvas.addEventListener('webglcontextcreationerror', _onContextCreationError, false);
    (gl as unknown as { _disposeListeners?: () => void })._disposeListeners = () =>
    {
        canvas.removeEventListener('webglcontextlost', _onContextLost, false);
        canvas.removeEventListener('webglcontextrestored', _onContextRestore, false);
        canvas.removeEventListener('webglcontextcreationerror', _onContextCreationError, false);
    };

    return gl;
}

function _onContextLost(event: Event)
{
    event.preventDefault();

    console.warn('WebGLRenderer: Context Lost.');
}

function _onContextRestore()
{
    console.warn('WebGLRenderer: Context Restored.');
}

function _onContextCreationError(event: WebGLContextEvent)
{
    console.error('WebGLRenderer: A WebGL context could not be created. Reason: ', event.statusMessage);
}

function getWebGLContext(canvas: HTMLCanvasElement | OffscreenCanvas, canvasContext: CanvasContext): WebGLRenderingContext
{
    const contextAttributes = Object.assign({}, defaultWebGLContextAttributes, canvasContext.webGLContextAttributes);

    // 显式指定上下文类型时严格遵守（WebGL1 / WebGL2 能力分层由调用方决定）
    const requested = canvasContext.webGLcontextId;
    if (requested)
    {
        const requestedGl = canvas.getContext(requested as 'webgl2' | 'webgl', contextAttributes);
        if (requestedGl)
        {
            return requestedGl as WebGLRenderingContext;
        }
        if (requested === 'webgl')
        {
            const legacyGl = canvas.getContext('experimental-webgl' as 'webgl', contextAttributes);
            if (legacyGl)
            {
                return legacyGl as WebGLRenderingContext;
            }
        }
        console.warn(`无法使用用户提供参数获取指定WebGL上下文（${requested}）`, contextAttributes);
    }

    // 自动模式：优先 WebGL2，不可用时降级 WebGL1
    const gl = canvas.getContext('webgl2', contextAttributes)
        || canvas.getContext('webgl2')
        || canvas.getContext('webgl', contextAttributes)
        || canvas.getContext('webgl');

    if (!gl)
    {
        throw new Error('无法获取WebGL上下文（WebGL2/WebGL1 均不可用）');
    }

    return gl as WebGLRenderingContext;
}
