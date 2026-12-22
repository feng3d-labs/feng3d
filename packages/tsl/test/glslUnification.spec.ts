import { describe, expect, it } from 'vitest';
import {
    attribute,
    builtin,
    compileTslShaderSet,
    compute,
    float,
    forU32_,
    fragment,
    getGlslCapabilities,
    gl_Position,
    int,
    let_,
    mat4,
    return_,
    sampler2D,
    sampler3D,
    samplerCube,
    struct,
    texture,
    textureLod,
    uint,
    uniform,
    varying,
    vec2,
    vec3,
    vec4,
    vertex,
    workgroupBarrier,
    switch_,
} from '../src/index';

/**
 * GLSL 生成统一化（WebGL2 ES3.00 / WebGL1 ES1.00 能力子集）验收。
 */
describe('TSL GLSL 统一化', () =>
{
    describe('能力矩阵（显式 feature flags）', () =>
    {
        it('WebGL1（ES1.00）不声明 UBO / 显式 attribute location / uint / 纹理数组 / 3D / 比较采样器', () =>
        {
            const c1 = getGlslCapabilities(1);
            const c2 = getGlslCapabilities(2);

            expect(c1.version).toBe(1);
            expect(c1.uniformBlocks).toBe(false);
            expect(c1.explicitAttributeLocations).toBe(false);
            expect(c1.uintTypes).toBe(false);
            expect(c1.textureArrays).toBe(false);
            expect(c1.texture3D).toBe(false);
            expect(c1.comparisonSamplers).toBe(false);
            expect(c1.vertexId).toBe(false);
            expect(c1.compute).toBe(false);

            expect(c2.version).toBe(2);
            expect(c2.uniformBlocks).toBe(true);
            expect(c2.explicitAttributeLocations).toBe(true);
            expect(c2.uintTypes).toBe(true);
            expect(c2.textureArrays).toBe(true);
            expect(c2.texture3D).toBe(true);
            expect(c2.comparisonSamplers).toBe(true);
            expect(c2.vertexId).toBe(true);
            expect(c2.compute).toBe(false);
        });
    });

    describe('版本 1 / 2 生成差异', () =>
    {
        it('WebGL2 生成 #version 300 es + UBO + layout(location) + out/in + fragColor', () =>
        {
            const Transform = struct('TransformUniforms', { u_modelMatrix: mat4 });
            const transform = Transform(uniform('transform', 0, 0));
            const a_position = vec3(attribute('a_position', 0));
            const v_color = vec4(varying('color', 0));
            const vs = vertex('main', () =>
            {
                const worldPosition = let_('worldPosition', transform.u_modelMatrix.multiply(vec4(a_position, 1.0)));
                gl_Position.assign(worldPosition);
                v_color.assign(a_position);
            });
            const fs = fragment('main', () =>
            {
                return_(v_color);
            });

            const v2 = vs.toGLSL(2);
            const f2 = fs.toGLSL(2);

            expect(v2).toContain('#version 300 es');
            expect(v2).toContain('layout(location = 0) in vec3 a_position;');
            expect(v2).toContain('layout(std140, column_major) uniform;');
            expect(v2).toContain('uniform TransformUniforms');
            expect(v2).toContain('} transform;');
            expect(v2).toContain('out vec4 v_color;');
            expect(f2).toContain('#version 300 es');
            expect(f2).toContain('in vec4 v_color;');
            expect(f2).toContain('layout(location = 0) out vec4 fragColor;');
            expect(f2).toContain('fragColor = v_color; return;');
        });

        it('WebGL1 降级为普通 struct uniform + attribute/varying + gl_FragColor', () =>
        {
            const Transform = struct('TransformUniforms', { u_modelMatrix: mat4, u_ITModelMatrix: mat4 });
            const transform = Transform(uniform('transform', 0, 0));
            const a_position = vec3(attribute('a_position', 0));
            const v_color = vec4(varying('color', 0));
            const vs = vertex('main', () =>
            {
                const worldPosition = let_('worldPosition', transform.u_modelMatrix.multiply(vec4(a_position, 1.0)));
                gl_Position.assign(worldPosition);
                v_color.assign(a_position);
            });
            const fs = fragment('main', () =>
            {
                return_(v_color);
            });

            const v1 = vs.toGLSL(1);
            const f1 = fs.toGLSL(1);

            expect(v1).not.toContain('#version');
            expect(v1).not.toContain('layout(');
            expect(v1).toContain('attribute vec3 a_position;');
            expect(v1).toContain('struct TransformUniforms');
            expect(v1).toContain('uniform TransformUniforms transform;');
            expect(v1).toContain('varying vec4 v_color;');
            expect(f1).not.toContain('#version');
            expect(f1).not.toContain('layout(');
            expect(f1).toContain('varying vec4 v_color;');
            expect(f1).toContain('gl_FragColor = v_color; return;');
            expect(f1).not.toContain('fragColor');
        });

        it('WebGL1 立方体贴图使用 textureCube；WebGL2 使用 texture', () =>
        {
            const s = samplerCube(uniform('s_envMap', 1, 4));
            const coord = vec3(0.0, 0.0, 1.0);
            const f = fragment('main', () =>
            {
                return_(texture(s, coord));
            });

            expect(f.toGLSL(2)).toContain('texture(s_envMap, vec3(0.0, 0.0, 1.0))');
            expect(f.toGLSL(1)).toContain('textureCube(s_envMap, vec3(0.0, 0.0, 1.0))');
        });

        it('GLSL varying 使用 v_ 前缀，避免与同名的局部变量冲突', () =>
        {
            const transform = struct('TransformUniforms', { u_modelMatrix: mat4 })(uniform('transform', 0, 0));
            const a_position = vec3(attribute('a_position', 0));
            const v_world = vec3(varying('worldPosition', 0));
            const vs = vertex('main', () =>
            {
                const worldPosition = let_('worldPosition', transform.u_modelMatrix.multiply(vec4(a_position, 1.0)));
                gl_Position.assign(worldPosition);
                v_world.assign(worldPosition.xyz);
            });

            const glsl = vs.toGLSL(2);

            expect(glsl).toContain('out vec3 v_worldPosition;');
            expect(glsl).toContain('vec4 worldPosition = transform.u_modelMatrix * vec4(a_position, 1.0);');
            expect(glsl).toContain('v_worldPosition = worldPosition.xyz;');
        });

        it('vec2 / vec4 与数字相乘生成浮点字面量（GLSL 不允许 vec2 * int）', () =>
        {
            const f = fragment('main', () =>
            {
                return_(vec4(vec2(1.0, 2.0).multiply(2), 0.0, 1.0));
            });

            expect(f.toGLSL(2)).toContain('vec2(1.0, 2.0) * 2.0');
        });
    });

    describe('不支持能力的显式报错（不静默生成错误代码）', () =>
    {
        it('WebGL1 显式拒绝 sampler3D / 纹理数组 / uint / gl_VertexID / forU32_ / textureLod', () =>
        {
            const s3 = sampler3D(uniform('volume', 0, 0));
            const f3 = fragment('main', () =>
            {
                return_(texture(s3, vec3(0.5, 0.5, 0.5)));
            });
            expect(() => f3.toGLSL(1)).toThrow(/sampler3D/);

            const fUint = fragment('main', () =>
            {
                return_(vec4(float(uint(1)), 0.0, 0.0, 1.0));
            });
            expect(() => fUint.toGLSL(1)).toThrow(/uint/);

            const vId = vertex('main', () =>
            {
                const id = uint(builtin('gl_VertexID'));
                gl_Position.assign(vec4(float(id), 0.0, 0.0, 1.0));
            });
            expect(() => vId.toGLSL(1)).toThrow(/gl_VertexID/);

            const fLoop = fragment('main', () =>
            {
                const acc = float(0.0);
                forU32_('i', 0, uint(4), () => { void acc; });
                return_(vec4(0.0, 0.0, 0.0, 1.0));
            });
            expect(() => fLoop.toGLSL(1)).toThrow(/forU32_/);

            const s2 = sampler2D(uniform('tex', 0, 0));
            const fLod = fragment('main', () =>
            {
                return_(textureLod(s2, vec2(0.0, 0.0), float(0.0)));
            });
            expect(() => fLod.toGLSL(1)).toThrow(/textureLod/);
        });

        it('compute / storage / barrier / override 在 GLSL 中一律显式拒绝（WebGPU 专属）', () =>
        {
            const c = compute('main', [8, 8], () => { return_(uint(0)); });

            expect(() => c.toGLSL()).toThrow(/compute/);

            const fBarrier = fragment('main', () =>
            {
                workgroupBarrier();
                return_(vec4(1.0, 0.0, 0.0, 1.0));
            });
            expect(() => fBarrier.toGLSL(2)).toThrow(/barrier/);

            const fSwitch = fragment('main', () =>
            {
                switch_(int(1), (sw) => { sw.case_(1, () => { return_(vec4(1.0, 0.0, 0.0, 1.0)); }); });
                return_(vec4(0.0, 0.0, 0.0, 1.0));
            });
            expect(() => fSwitch.toGLSL(1)).toThrow(/switch/);
            expect(fSwitch.toGLSL(2)).toContain('switch (1)');

            const vsOverride = vertex('main', () =>
            {
                gl_Position.assign(vec4(0.0, 0.0, 0.0, 1.0));
            }, { overrides: { scale: 2.0 } });
            expect(() => vsOverride.toGLSL(2)).toThrow(/override/);
        });
    });

    describe('compileTslShaderSet 统一多目标 + 布局 + 降级说明', () =>
    {
        it('一次 TSL 定义生成 WGSL / GLSL ES3.00 / ES1.00 与统一布局', () =>
        {
            const set = compileTslShaderSet(() =>
            {
                const Transform = struct('TransformUniforms', { u_modelMatrix: mat4 });
                const transform = Transform(uniform('transform', 0, 0));
                const a_position = vec3(attribute('a_position', 0));
                const v_uv = vec2(varying('uv', 0));
                const s_diffuse = sampler2D(uniform('s_diffuse', 1, 0));
                const vs = vertex('main', () =>
                {
                    gl_Position.assign(transform.u_modelMatrix.multiply(vec4(a_position, 1.0)));
                    v_uv.assign(vec2(0.5, 0.5));
                });
                const fs = fragment('main', () =>
                {
                    return_(texture(s_diffuse, v_uv));
                });

                return { vertex: vs, fragment: fs };
            }, { includeGlsl1: true });

            expect(set.wgsl.vertex).toContain('@vertex');
            expect(set.wgsl.fragment).toContain('@fragment');
            expect(set.glsl.es3?.vertex).toContain('#version 300 es');
            expect(set.glsl.es1?.vertex).not.toContain('#version');
            expect(set.errors.es3).toBeUndefined();
            expect(set.errors.es1).toBeUndefined();

            expect(set.layout.attributes.map(a => `${a.name}@${a.location}`)).toEqual(['a_position@0']);
            expect(set.layout.uniforms.map(u => `${u.name}:${u.structName}`)).toEqual(['transform:TransformUniforms']);
            expect(set.layout.samplers.map(s => s.name)).toEqual(['s_diffuse']);
            expect(set.layout.varyings.map(v => `${v.name}@${v.location}`)).toEqual(['uv@0']);
            expect(set.layout.fragmentOutputs).toEqual([{ location: 0, name: 'fragColor' }]);
        });

        it('WebGL1 不支持的特性记录在 errors.es1（不抛出，供调用方降级）', () =>
        {
            const set = compileTslShaderSet(() =>
            {
                const a_position = vec3(attribute('a_position', 0));
                const volume = sampler3D(uniform('volume', 0, 0));
                const vs = vertex('main', () =>
                {
                    gl_Position.assign(vec4(a_position, 1.0));
                });
                const fs = fragment('main', () =>
                {
                    return_(texture(volume, vec3(0.5, 0.5, 0.5)));
                });

                return { vertex: vs, fragment: fs };
            }, { includeGlsl1: true });

            expect(set.glsl.es3).toBeDefined();
            expect(set.glsl.es1).toBeUndefined();
            expect(set.errors.es1).toContain('sampler3D');
        });

        it('支持按 WebGL1 能力子集单独构建并记录显式降级项', () =>
        {
            const set = compileTslShaderSet(() =>
            {
                const a_position = vec3(attribute('a_position', 0));
                const vs = vertex('main', () => { gl_Position.assign(vec4(a_position, 1.0)); });
                const fs = fragment('main', () => { return_(vec4(1.0, 0.0, 0.0, 1.0)); });

                return { vertex: vs, fragment: fs };
            }, {
                includeGlsl1: true,
                webgl1Degradations: ['shadowMap', 'envMap'],
                buildGlsl1: () =>
                {
                    const a_position = vec3(attribute('a_position', 0));
                    const vs = vertex('main', () => { gl_Position.assign(vec4(a_position, 1.0)); });
                    const fs = fragment('main', () => { return_(vec4(0.0, 1.0, 0.0, 1.0)); });

                    return { vertex: vs, fragment: fs };
                },
            });

            expect(set.glsl.es1?.fragment).toContain('vec4(0.0, 1.0, 0.0, 1.0)');
            expect(set.degradations.webgl1).toEqual(['shadowMap', 'envMap']);
        });

        it('统一布局记录精度声明、渲染状态与三目标管线变体映射', () =>
        {
            const set = compileTslShaderSet(() =>
            {
                const a_position = vec3(attribute('a_position', 0));
                const vs = vertex('main', () => { gl_Position.assign(vec4(a_position, 1.0)); });
                const fs = fragment('main', () => { return_(vec4(1.0, 0.0, 0.0, 1.0)); });

                return { vertex: vs, fragment: fs };
            }, {
                includeGlsl1: true,
                state: {
                    topology: 'triangle-list',
                    cullFace: 'back',
                    frontFace: 'ccw',
                    depthWriteEnabled: true,
                    depthCompare: 'less',
                    blend: false,
                    colorTargetCount: 1,
                },
            });

            expect(set.layout.precisions).toEqual(expect.arrayContaining([
                { stage: 'vertex', type: 'float', precision: 'highp', source: 'builtin' },
                { stage: 'fragment', type: 'float', precision: 'highp', source: 'default' },
            ]));
            expect(set.layout.state).toEqual({
                topology: 'triangle-list',
                cullFace: 'back',
                frontFace: 'ccw',
                depthWriteEnabled: true,
                depthCompare: 'less',
                blend: false,
                colorTargetCount: 1,
            });
            expect(set.layout.variants.wgsl).toMatchObject({
                target: 'webgpu', language: 'wgsl', shaderKey: 'wgsl',
                vertexEntryPoint: 'main', fragmentEntryPoint: 'main',
                vertexSourceAvailable: true, fragmentSourceAvailable: true,
            });
            expect(set.layout.variants.glslEs3).toMatchObject({
                target: 'webgl2', language: 'glsl-es3', shaderKey: 'es3',
                vertexSourceAvailable: true, fragmentSourceAvailable: true,
            });
            expect(set.layout.variants.glslEs1).toMatchObject({
                target: 'webgl1', language: 'glsl-es1', shaderKey: 'es1',
                vertexSourceAvailable: true, fragmentSourceAvailable: true,
            });
        });
    });
});
