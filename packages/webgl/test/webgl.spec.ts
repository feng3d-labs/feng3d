import { afterEach, describe, expect, it, vi } from 'vitest';
import { Buffer } from '@feng3d/render-api';
import { WebGL } from '../src/WebGL';
import * as internal from '../src/internal';
import { updateBufferBinding, disposeGLBindings } from '../src/utils/updateBufferBinding';
import { defaultWebGLContextAttributes } from '../src/data/polyfills/CanvasContext';
import { detectWebGLCapabilities, isWebGL2Context } from '../src/data/Capabilities';
import { runUniform } from '../src/internal/runUniform';
import { getGLProgram, selectStageSource } from '../src/caches/getGLProgram';

/**
 * 构造用于着色器编译/链接/回退测试的最小 WebGL 上下文。
 *
 * @param webgl2 是否模拟 WebGL2 上下文
 * @param failOn 触发失败的关键词（出现在源码中的记录）
 */
function fakeProgramGL(webgl2: boolean, failOn: { compile?: string; link?: string } = {})
{
    const sources = new Map<any, string>();
    const log: string[] = [];
    const base: any = {
        _programs: {},
        _shaders: {},
        VERTEX_SHADER: 'VERTEX_SHADER',
        FRAGMENT_SHADER: 'FRAGMENT_SHADER',
        COMPILE_STATUS: 'COMPILE_STATUS',
        LINK_STATUS: 'LINK_STATUS',
        ACTIVE_ATTRIBUTES: 'ACTIVE_ATTRIBUTES',
        ACTIVE_UNIFORMS: 'ACTIVE_UNIFORMS',
        ACTIVE_UNIFORM_BLOCKS: 'ACTIVE_UNIFORM_BLOCKS',
        createShader: (type: string) => ({ type }),
        shaderSource: (shader: any, code: string) => { sources.set(shader, code); },
        compileShader: (shader: any) => { log.push(`compile:${sources.get(shader)}`); },
        getShaderParameter: (shader: any, pname: string) =>
        {
            if (pname !== 'COMPILE_STATUS') return 0;
            const code = sources.get(shader) ?? '';
            return !(failOn.compile && code.includes(failOn.compile));
        },
        getShaderInfoLog: (shader: any) => `compile-error:${sources.get(shader)}`,
        deleteShader: () => {},
        createProgram: () => ({ shaders: [] as any[], linkOk: true }),
        attachShader: (program: any, shader: any) => { program.shaders.push(shader); },
        linkProgram: (program: any) =>
        {
            log.push('link');
            const all = program.shaders.map((shader: any) => sources.get(shader) ?? '').join('\n');
            program.linkOk = !(failOn.link && all.includes(failOn.link));
        },
        getProgramParameter: (program: any, pname: string) =>
        {
            if (pname === 'LINK_STATUS') return program.linkOk;
            return 0;
        },
        getProgramInfoLog: () => 'link-error',
        deleteProgram: () => {},
        getAttribLocation: () => 0,
        getUniformLocation: () => ({}),
    };
    if (webgl2)
    {
        base.getActiveUniformBlockParameter = () => new Uint32Array(0);
    }
    return base;
}

/** 临时安装 WebGL2RenderingContext 全局，让 isWebGL2Context 返回 true */
function installWebGL2Global()
{
    const previous = (globalThis as any).WebGL2RenderingContext;
    class FakeWebGL2RenderingContext { }
    (globalThis as any).WebGL2RenderingContext = FakeWebGL2RenderingContext;

    return {
        create: (gl: any) => Object.assign(Object.create(FakeWebGL2RenderingContext.prototype), gl),
        restore: () => { (globalThis as any).WebGL2RenderingContext = previous; },
    };
}

afterEach(() =>
{
    vi.restoreAllMocks();
});

function fakeGL()
{
    const gl: any = {
        _bufferBindingEffects: [],
        _glCleanups: [],
        _programs: {},
        _shaders: {},
        _bufferMap: new WeakMap(),
        _textures: new WeakMap(),
        _renderbuffers: new WeakMap(),
        _framebuffers: new WeakMap(),
        _samplers: new WeakMap(),
        _transforms: new WeakMap(),
    };
    return gl;
}

describe('@feng3d/webgl restored package', () =>
{
    it('exports WebGL / internal / polyfill defaults', () =>
    {
        expect(typeof WebGL).toBe('function');
        expect(typeof internal.getGLTexture).toBe('function');
        expect(defaultWebGLContextAttributes.depth).toBe(true);
        expect(defaultWebGLContextAttributes.stencil).toBe(true);
    });

    it('throws a clear error when WebGL constructor is called without canvasContext', () =>
    {
        expect(() => new WebGL(undefined as any)).toThrow(/canvasContext/);
    });

    it('throws a clear error when canvas element cannot be resolved', () =>
    {
        expect(() => new WebGL({ canvasId: 'not-exist-element-for-webgl-test' } as any)).toThrow(/无法解析画布元素/);
    });

    it('isolates uniform block buffers per layout and context-local (does not mutate shared BufferBinding.bufferView)', async () =>
    {
        const gl = fakeGL();
        const shared: any = { value: { u_diffuseInput: { __type__: 'Color4', r: 0.25, g: 0.5, b: 0.75, a: 1 } } };
        const infoA: any = { size: 16, items: [{ paths: ['u_diffuseInput'], offset: 0, size: 16, Cls: Float32Array }] };
        const infoB: any = { size: 32, items: [
            { paths: ['u_diffuseInput'], offset: 0, size: 16, Cls: Float32Array },
            { paths: ['u_extra'], offset: 16, size: 4, Cls: Float32Array },
        ] };

        const viewA = updateBufferBinding(gl, infoA, shared);
        const viewB = updateBufferBinding(gl, infoB, shared);
        expect(viewA).toBeInstanceOf(Uint8Array);
        expect(viewB).toBeInstanceOf(Uint8Array);
        expect(viewA.byteLength).toBe(16);
        expect(viewB.byteLength).toBe(32);
        expect(viewA).not.toBe(viewB);
        expect(shared.bufferView).toBeUndefined();

        // 同一上下文 + 同一 layout 复用同一缓冲
        expect(updateBufferBinding(gl, infoA, shared)).toBe(viewA);

        // 值写入：Color4 转 vec4，通过该上下文独立 Buffer 的 writeBuffers 上传
        const bufA = Buffer.getBuffer(viewA.buffer);
        const writesA = bufA.writeBuffers || [];
        expect(writesA.length).toBe(1);
        expect(Array.from(writesA[0].data as Float32Array)).toEqual([0.25, 0.5, 0.75, 1]);
        expect(writesA[0].bufferOffset).toBe(0);
        expect(writesA[0].size).toBe(4);

        // 不同上下文拥有独立缓冲
        const gl2 = fakeGL();
        const viewA2 = updateBufferBinding(gl2, infoA, shared);
        expect(viewA2).not.toBe(viewA);

        disposeGLBindings(gl);
        disposeGLBindings(gl2);
        expect(gl._bufferBindingEffects.length).toBe(0);
    });

    it('detectWebGLCapabilities 按能力显式分层（WebGL1 不强行声明 WebGL2 专属能力）', () =>
    {
        const fakeGl1: any = { getExtension: () => null };

        expect(isWebGL2Context(fakeGl1)).toBe(false);
        const caps = detectWebGLCapabilities(fakeGl1);

        expect(caps.webglVersion).toBe(1);
        expect(caps.glslVersion).toBe(1);
        expect(caps.uniformBuffers).toBe(false);
        expect(caps.explicitAttributeLocations).toBe(false);
        expect(caps.uintTypes).toBe(false);
        expect(caps.integerSamplers).toBe(false);
        expect(caps.textureArrays).toBe(false);
        expect(caps.texture3D).toBe(false);
        expect(caps.comparisonSamplers).toBe(false);
        expect(caps.texelFetch).toBe(false);
        expect(caps.textureLod).toBe(false);
        expect(caps.textureSize).toBe(false);
        expect(caps.derivatives).toBe(false);
        expect(caps.vertexId).toBe(false);
        expect(caps.uintLoops).toBe(false);
        expect(caps.compute).toBe(false);
        expect(caps.shadowMap).toBe(false);
        expect(caps.pointSpotLights).toBe(false);
        expect(caps.envMap).toBe(false);
    });

    it('runUniform 按原始向量分量数上传（WebGL1 的 uniform2fv/uniform3fv 不接受长度 4 的数组）', () =>
    {
        const calls: Array<{ method: string, data: unknown }> = [];
        const gl: any = {
            uniform1fv: (location: unknown, data: unknown) => calls.push({ method: 'uniform1fv', data }),
            uniform2fv: (location: unknown, data: unknown) => calls.push({ method: 'uniform2fv', data }),
            uniform3fv: (location: unknown, data: unknown) => calls.push({ method: 'uniform3fv', data }),
            uniform4fv: (location: unknown, data: unknown) => calls.push({ method: 'uniform4fv', data }),
            uniform1iv: (location: unknown, data: unknown) => calls.push({ method: 'uniform1iv', data }),
        };
        const info: any = { location: {} as WebGLUniformLocation };

        runUniform(gl, 'FLOAT_VEC2', info, { value: { x: 256, y: 128 } } as any);
        runUniform(gl, 'FLOAT_VEC3', info, { value: { x: 1, y: 2, z: 3 } } as any);
        runUniform(gl, 'FLOAT_VEC4', info, { value: { r: 0.1, g: 0.2, b: 0.3, a: 0.4 } } as any);
        runUniform(gl, 'FLOAT', info, { value: { value: 1.5 } } as any);
        runUniform(gl, 'FLOAT_VEC2', info, { value: [256, 256] } as any);

        expect(calls[0]).toEqual({ method: 'uniform2fv', data: [256, 128] });
        expect(calls[1]).toEqual({ method: 'uniform3fv', data: [1, 2, 3] });
        expect(calls[2]).toEqual({ method: 'uniform4fv', data: [0.1, 0.2, 0.3, 0.4] });
        expect(calls[3]).toEqual({ method: 'uniform1fv', data: [1.5] });
        expect(calls[4]).toEqual({ method: 'uniform2fv', data: [256, 256] });
    });

    it('converts feng3d plain-data uniform values (Vector3/Matrix4x4/Color4)', async () =>
    {
        const gl = fakeGL();
        const binding: any = { value: { u_matrix: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }, u_vec: { x: 1, y: 2, z: 3 }, u_color: { r: 0.1, g: 0.2, b: 0.3, a: 0.4 } } };
        const info: any = {
            size: 96,
            items: [
                { paths: ['u_matrix'], offset: 0, size: 64, Cls: Float32Array },
                { paths: ['u_vec'], offset: 64, size: 12, Cls: Float32Array },
                { paths: ['u_color'], offset: 80, size: 16, Cls: Float32Array },
            ],
        };
        const view = updateBufferBinding(gl, info, binding);
        const buf = Buffer.getBuffer(view.buffer);
        const writes = buf.writeBuffers || [];
        expect(writes.length).toBe(3);
        expect(Array.from(writes[0].data as Float32Array)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        expect(writes[0].bufferOffset).toBe(0);
        expect(Array.from(writes[1].data as Float32Array)).toEqual([1, 2, 3, 0]);
        expect(writes[1].size).toBe(3);
        expect(writes[1].bufferOffset).toBe(64);
        expect(Array.from(writes[2].data as Float32Array).map((v) => Math.round(v * 10) / 10)).toEqual([0.1, 0.2, 0.3, 0.4]);
        expect(writes[2].bufferOffset).toBe(80);
        // 不污染共享 binding
        expect(binding.bufferView).toBeUndefined();
        disposeGLBindings(gl);
    });
});

describe('@feng3d/webgl GLSL 选择 / 显式回退 / WebGL1 缺能力子集行为', () =>
{
    it('selectStageSource：WebGL2 首选 glsl、保留 glslLegacy；WebGL1 仅 glsl1 缺失显式报错', () =>
    {
        const gl1: any = {};
        // WebGL1：仅提供 ES3.00 glsl（无 glsl1/code）→ 明确报错，不把 ES3 交给 WebGL1
        expect(() => selectStageSource(gl1, 'vertex', { glsl: '#version 300 es\nvoid main(){}' }))
            .toThrow(/\[WebGL1\] vertex 着色器缺少 GLSL ES 1\.00（glsl1）能力子集代码/);
        expect(selectStageSource(gl1, 'vertex', { glsl: '#version 300 es', glsl1: 'es1-vertex' }))
            .toEqual({ primary: 'es1-vertex', fallback: undefined, key: 'webgl1\nes1-vertex' });
        // WebGL1 允许调用方直接提供 code（历史手写入口兼容）
        expect(selectStageSource(gl1, 'fragment', { code: 'legacy-es1-code' }).primary).toBe('legacy-es1-code');

        const env = installWebGL2Global();
        try
        {
            const gl2: any = env.create({});
            const selected = selectStageSource(gl2, 'fragment', {
                glsl: 'tsl-es3',
                glsl1: 'tsl-es1',
                glslLegacy: 'legacy-es3',
            });

            expect(selected.primary).toBe('tsl-es3');
            expect(selected.fallback).toBe('legacy-es3');
            expect(selectStageSource(gl2, 'fragment', { glsl: 'tsl-es3' }).fallback).toBeUndefined();
            expect(() => selectStageSource(gl2, 'vertex', { wgsl: 'wgsl-only' })).toThrow(/\[WebGL2\]/);
        }
        finally
        {
            env.restore();
        }
    });

    it('WebGL2 强制 TSL GLSL 编译失败 → console.warn 并回退 glslLegacy', () =>
    {
        const env = installWebGL2Global();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try
        {
            const gl = env.create(fakeProgramGL(true, { compile: 'TSL_FAIL' }));
            const material: any = {
                vertex: { glsl: 'TSL_FAIL_VERTEX', glslLegacy: 'LEGACY_VERTEX' },
                fragment: { glsl: 'OK_TSL_FRAG', glslLegacy: 'LEGACY_FRAG', targets: [{}] },
            };
            const program = getGLProgram(gl, material);

            expect(program.vertex).toBe('LEGACY_VERTEX');
            expect(program.fragment).toBe('LEGACY_FRAG');
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('[WebGL] TSL 生成 GLSL 编译/链接失败，显式回退到历史手写 GLSL'));
        }
        finally
        {
            env.restore();
        }
    });

    it('WebGL2 强制 TSL GLSL 链接失败 → console.warn 并回退 glslLegacy；两侧均失败抛出合并错误', () =>
    {
        const env = installWebGL2Global();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try
        {
            const gl = env.create(fakeProgramGL(true, { link: 'TSL_LINK_FAIL' }));
            const material: any = {
                vertex: { glsl: 'TSL_LINK_FAIL_VERTEX', glslLegacy: 'LEGACY_VERTEX' },
                fragment: { glsl: 'OK_TSL_FRAG', glslLegacy: 'LEGACY_FRAG', targets: [{}] },
            };
            const program = getGLProgram(gl, material);

            expect(program.vertex).toBe('LEGACY_VERTEX');
            expect(program.fragment).toBe('LEGACY_FRAG');
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('编译/链接失败'));

            // TSL 和手写 GLSL 都编译失败 → 抛出包含双方信息的错误
            const glBoth = env.create(fakeProgramGL(true, { compile: 'TSL_FAIL', link: 'LEGACY_FAIL' }));
            const badMaterial: any = {
                vertex: { glsl: 'TSL_FAIL_VERTEX', glslLegacy: 'LEGACY_FAIL_VERTEX' },
                fragment: { glsl: 'OK_TSL_FRAG', glslLegacy: 'LEGACY_FAIL_FRAG', targets: [{}] },
            };
            expect(() => getGLProgram(glBoth, badMaterial)).toThrow(/回退历史手写 GLSL 也失败/);
        }
        finally
        {
            env.restore();
        }
    });

    it('WebGL1 缺 glsl1 显式抛错；提供 glsl1 但运行期编译失败时不静默回退 ES3', () =>
    {
        const gl: any = Object.assign(fakeGL(), fakeProgramGL(false, { compile: 'WEBGL1_FAIL' }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const missing: any = {
            vertex: { glsl: '#version 300 es\nvoid main(){}' },
            fragment: { glsl: '#version 300 es\nprecision highp float;\nvoid main(){}', targets: [{}] },
        };
        expect(() => getGLProgram(gl, missing)).toThrow(/\[WebGL1\] vertex 着色器缺少 GLSL ES 1\.00（glsl1）/);

        const failing: any = {
            vertex: { glsl1: 'WEBGL1_FAIL_VERTEX' },
            fragment: { glsl1: 'OK_ES1_FRAG', targets: [{}] },
        };
        expect(() => getGLProgram(gl, failing)).toThrow(/\[WebGL1\/GLSL ES 1\.00\] 编译 顶点着色器失败/);

        const ok: any = {
            vertex: { glsl1: 'OK_ES1_VERTEX' },
            fragment: { glsl1: 'OK_ES1_FRAG', targets: [{}] },
            tslDegradations: ['shadowMap', 'pointLights'],
        };
        const program = getGLProgram(gl, ok);
        expect(program.vertex).toBe('OK_ES1_VERTEX');
        expect(program.fragment).toBe('OK_ES1_FRAG');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[WebGL1] 使用 GLSL ES 1.00 能力子集，已显式降级省略特性：shadowMap, pointLights'));
    });
});
