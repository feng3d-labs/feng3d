import { describe, expect, it } from 'vitest';
import { resolveInstanceTransformVec4 } from '../src/quality/scale-constants';
import { buildShadowUniformValues } from '../src/quality/shadow';
import { buildSharedShadowUniformValues, resolveSharedShadowSource } from '../src/quality/shared-shadow';
import { buildTriCullUniformValues, cullTrianglesReference, type TriCullGeometry } from '../src/quality/tri-cull';
import { buildVmRenderShaders, vmRenderUniformsStruct } from '../src/shaders/tsl/material';
import { buildVmShadowVertexShader, vmShadowUniformsStruct } from '../src/shaders/tsl/shadow';
import { buildVmTriCullShader, vmTriCullUniformsStruct } from '../src/shaders/tsl/triCull';
import { buildVmVisibilityShaders, vmVisResolveUniformsStruct } from '../src/shaders/tsl/visibility';

describe('@feng3d/virtual-mesh #1059 跨变换实例共享：着色器侧实例变换 + 四流复用（纯函数/着色器单测）', () =>
{
    it('resolveInstanceTransformVec4：缺省/非法值回退恒等，合法平移+均匀缩放原样输出', () =>
    {
        expect(resolveInstanceTransformVec4(undefined)).toEqual([0, 0, 0, 1]);
        expect(resolveInstanceTransformVec4(null)).toEqual([0, 0, 0, 1]);
        expect(resolveInstanceTransformVec4({ translation: [Number.NaN, Infinity, 3], scale: Number.NaN })).toEqual([0, 0, 3, 1]);
        expect(resolveInstanceTransformVec4({ translation: [1.5, -2, 0.25], scale: 0.5 })).toEqual([1.5, -2, 0.25, 0.5]);
    });

    it('uniform 构建器输出 instanceTransform vec4（缺省 0,0,0,1；显式值透传）', () =>
    {
        const clusterU32 = new Uint32Array(20);
        const clusterF32 = new Float32Array(clusterU32.buffer);

        clusterF32[0] = 1; clusterF32[1] = 2; clusterF32[2] = 3; clusterF32[3] = 4;
        const bucketBase = new Uint32Array([0, 1, 2, 3]);
        const transform = { translation: [4, -2, 1] as const, scale: 0.5 };
        const self = buildShadowUniformValues({
            clusterU32, clusterCount: 1, modelScale: 1, lightDirection: [0, 1, 0], shadowStrength: 1, bucketBase, enabled: true,
        });
        const selfInst = buildShadowUniformValues({
            clusterU32, clusterCount: 1, modelScale: 1, lightDirection: [0, 1, 0], shadowStrength: 1, bucketBase, enabled: true, instanceTransform: transform,
        });

        expect(Array.from(self.instanceTransform)).toEqual([0, 0, 0, 1]);
        expect(Array.from(selfInst.instanceTransform)).toEqual([4, -2, 1, 0.5]);
        // 簇球在流式元数据中已按实例变换：AABB/相机不因 uniform 再变
        expect(Array.from(selfInst.params)).toEqual(Array.from(self.params));
        expect(Array.from(selfInst.lightViewProj)).toEqual(Array.from(self.lightViewProj));

        const sharedViewProj = new Float32Array(16);

        sharedViewProj[0] = 1;
        sharedViewProj[5] = 1;
        sharedViewProj[10] = 1;
        sharedViewProj[15] = 1;
        const sharedSource = resolveSharedShadowSource({
            texture: { id: 'shadow' } as never,
            viewProj: sharedViewProj,
            mapSize: 1024,
        })!;
        const shared = buildSharedShadowUniformValues({ source: sharedSource, bucketBase, modelScale: 2, enabled: true, instanceTransform: transform });

        expect(Array.from(shared.instanceTransform)).toEqual([4, -2, 1, 0.5]);

        const triDefault = buildTriCullUniformValues({
            viewProj: new Float32Array(16), width: 100, height: 80, minPixels: 0.25, backfaceEnabled: true, modelScale: 1, capacity: 10, bucketBase,
        });
        const triInst = buildTriCullUniformValues({
            viewProj: new Float32Array(16), width: 100, height: 80, minPixels: 0.25, backfaceEnabled: true, modelScale: 1, capacity: 10, bucketBase, instanceTransform: transform,
        });

        expect(Array.from(triDefault.instanceTransform)).toEqual([0, 0, 0, 1]);
        expect(Array.from(triInst.instanceTransform)).toEqual([4, -2, 1, 0.5]);
    });

    it('着色器 WGSL：render/pbr/shadow/visibility/triCull 全部包含并使用 instanceTransform 平移+缩放', () =>
    {
        const render = buildVmRenderShaders();
        const shadow = buildVmShadowVertexShader();
        const triCull = buildVmTriCullShader();
        const vis = buildVmVisibilityShaders();

        for (const code of [render.vertex, shadow, triCull, vis.vertex, vis.depthVertex, vis.resolve])
        {
            expect(code).toContain('instanceTransform');
        }
        expect(render.vertex).toContain('instanceTransform.w');
        expect(render.vertex).toContain('instanceTransform.xyz');
        expect(shadow).toContain('instanceTransform.w');
        expect(triCull).toContain('instanceTransform.w');
        expect(vis.resolve).toContain('instanceTransform.w');
        // uniform 结构体均含 instanceTransform 字段（WGSL struct 成员 vec4<f32>）
        for (const s of [vmRenderUniformsStruct(), vmShadowUniformsStruct(), vmTriCullUniformsStruct(), vmVisResolveUniformsStruct()])
        {
            expect(s).toBeTruthy();
        }
        for (const code of [render.vertex, shadow, triCull, vis.vertex, vis.depthVertex, vis.resolve])
        {
            expect(code).toMatch(/instanceTransform\s*:\s*vec4/);
        }
    });

    it('逐三角形剔除 CPU 参考与着色器同公式：实例平移/缩放结果与烘焙进顶点的结果一致', () =>
    {
        const viewProj = new Float32Array([
            1.5, 0, 0, 0,
            0, 2, 0, 0,
            0, 0, 1, 0,
            0, 0, 0, 1,
        ]);
        const makeGeometry = (vertexPos: Float32Array, modelScale: number, instanceTransform?: { translation: readonly [number, number, number]; scale: number }): TriCullGeometry =>
        {
            const clusterWords = new Uint32Array(20);

            clusterWords[12] = 0;
            clusterWords[13] = 0;
            clusterWords[14] = 2;

            return {
                clusterWords,
                vertexPos,
                indices: new Uint32Array([0x00020001, 0x00000003]),
                modelScale,
                instanceTransform,
                viewProj,
                width: 800,
                height: 600,
            };
        };
        // 两个三角形：0-1-2 与 0-2-3（四边形，四顶点）
        const locals = new Float32Array([
            0, 0, 0.2, 0,
            1, 0, 0.2, 0,
            1, 1, 0.2, 0,
            0, 1, 0.2, 0,
        ]);
        const baked = new Float32Array(locals.length);
        const transform = { translation: [3, -2, 0.5] as const, scale: 0.5 };
        const modelScale = 2;

        for (let i = 0; i < locals.length; i += 4)
        {
            baked[i] = locals[i] * modelScale * transform.scale + transform.translation[0];
            baked[i + 1] = locals[i + 1] * modelScale * transform.scale + transform.translation[1];
            baked[i + 2] = locals[i + 2] * modelScale * transform.scale + transform.translation[2];
            baked[i + 3] = locals[i + 3];
        }
        const params = { minPixels: 0.25, backfaceEnabled: true };
        const selected = [0];
        const buckets = [0, 0, 0, 0];
        const counts = [1, 0, 0, 0];
        const gpuStyle = cullTrianglesReference(selected, buckets, counts, makeGeometry(locals, modelScale, transform), params);
        const bakedStyle = cullTrianglesReference(selected, buckets, counts, makeGeometry(baked, 1), params);

        expect(gpuStyle.inputTriangles).toBe(2);
        expect(Array.from(gpuStyle.visibleRecords)).toEqual(Array.from(bakedStyle.visibleRecords));
        expect(gpuStyle.visibleTriangles).toBe(bakedStyle.visibleTriangles);
        expect(gpuStyle.culledBackface).toBe(bakedStyle.culledBackface);
    });
});
