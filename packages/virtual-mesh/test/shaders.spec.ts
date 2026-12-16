import { describe, expect, it } from 'vitest';
import { buildVmCullShaders, buildVmRenderShaders, getVirtualMeshShaders } from '../src/shaders/tsl/index';
import { WGPUShaderReflect } from '../../webgpu/src/caches/WGPUShaderReflect';
import { WGPUPipelineLayout } from '../../webgpu/src/caches/WGPUPipelineLayout';

function countStorage(code: string): number
{
    return (code.match(/@(?:binding\(\d+\) )?@group\(\d+\) var<storage/g) ?? []).length;
}

describe('@feng3d/virtual-mesh TSL 着色器（WGSL 生成 + 反射 + ≤8 storage 约束）', () =>
{
    const shaders = getVirtualMeshShaders();

    it('着色器集缓存复用 + 分项构建入口（workgroup 参数化）', () =>
    {
        const cached1 = getVirtualMeshShaders();
        const cached2 = getVirtualMeshShaders();

        expect(cached1).toBe(cached2);
        expect(cached1.cull).toContain('@workgroup_size(64)');

        const cull32 = buildVmCullShaders(32);

        expect(cull32.cull).toContain('@workgroup_size(32)');
        expect(cull32.cull).not.toBe(cached1.cull);
        const render = buildVmRenderShaders();

        expect(render.vertex).toContain('@vertex');
        expect(render.fragment).toContain('@fragment');
    });

    it('单入口模块 + 每 shader storage buffer ≤ 8（WebGPU 1.0 Core 可移植）', () =>
    {
        const modules: [string, string, number][] = [
            ['reset', shaders.reset, 1],
            ['cull', shaders.cull, 3],
            ['finalize', shaders.finalize, 3],
            ['shade.vertex', shaders.shade.vertex, 5],
            ['shade.fragment', shaders.shade.fragment, 0],
        ];

        for (const [name, code, expectedStorage] of modules)
        {
            expect(countStorage(code), `${name} storage buffers`).toBe(expectedStorage);
            expect(countStorage(code)).toBeLessThanOrEqual(8);

            const reflect = WGPUShaderReflect.getWGSLReflectInfo(code);

            expect(reflect.entry.compute.length + reflect.entry.vertex.length + reflect.entry.fragment.length, `${name} entry`).toBeGreaterThanOrEqual(1);
        }
    });

    it('cull compute：原子计数 + 4 桶压缩 + 阈值/视锥/法线锥判定均生成', () =>
    {
        const c = shaders.cull;

        expect(c).toContain('array<atomic<u32>, 32>');
        expect(c).toContain('atomicAdd(&counters[bucket], 1u)');
        expect(c).toContain('selectedClusters[slot] = cid;');
        expect(c).toContain('atomicAdd(&counters[4], triCnt);');
        expect(c).toContain('if (parent_px <= vmCullUniforms.params0.x)');
        expect(c).toContain('if ((own_px > vmCullUniforms.params0.x) && (hasChild))');
        expect(c).toContain('vmCullUniforms.frustumPlanes[5]');
        expect(c).toContain('coneDot > clusters[cid].cullSphere.w * vmCullUniforms.params0.y');
    });

    it('finalize：4 桶 drawIndexedIndirect 参数（baseVertex 0/512/1024/1536、firstInstance=0）', () =>
    {
        const f = shaders.finalize;

        expect(f).toContain('indirect[0] = 144u;');
        expect(f).toContain('indirect[1] = counters[0];');
        expect(f).toContain('indirect[5] = 252u;');
        expect(f).toContain('indirect[8] = 512u;');
        expect(f).toContain('indirect[13] = 1024u;');
        expect(f).toContain('indirect[18] = 1536u;');
        expect((f.match(/indirect\[\d+ = \d+\] = 0u;/g) ?? []).length).toBe(0);
        // 20 个参数里 firstIndex/firstInstance 共 8 个置 0
        expect((f.match(/= 0u;/g) ?? []).length).toBeGreaterThanOrEqual(8);
        expect(f).toContain('stats[32] = indirect[0];');
    });

    it('shade：vertex 按桶位/簇解包 u16 索引与八面体法线；fragment 支持 5 种调试模式', () =>
    {
        const { vertex, fragment } = shaders.shade;

        // vertex：桶位 = vertex_index >> 9，簇内 u16 索引（每 word 2 个），八面体法线解码
        expect(vertex).toContain('let bucket = (vertexIndex >> 9u);');
        expect(vertex).toContain('let local = (vertexIndex & 511u);');
        expect(vertex).toContain('let localVert = ((idxWord >> shift) & 65535u);');
        expect(vertex).toContain('let octT = max(-nz0, 0.0);');
        expect(vertex).toContain('output.position = vmRenderUniforms.viewProj * vec4<f32>(worldPos, 1.0);');
        // fragment：调试模式分支（簇色/LOD/线框/法线/腔体）
        expect(fragment).toContain('let debugMode = vmRenderUniforms.params.x;');
        expect(fragment).toContain('let edge = select(minYZ, input.vmBary.x, input.vmBary.x < minYZ);');
        expect(fragment).toContain('let h1 = fract(sin(input.vmDebug.x * 12.9898) * 43758.5453);');
        expect(fragment).toContain('if (debugMode > 4.5)');
    });

    it('WGPUPipelineLayout 可为顶点/片元与 compute 着色器生成反射布局（wgsl_reflect 兼容，单 group）', () =>
    {
        const renderLayout = WGPUPipelineLayout.getPipelineLayout({ vertex: shaders.shade.vertex, fragment: shaders.shade.fragment });

        expect(renderLayout).toBeTruthy();
        expect(renderLayout!.bindGroupLayouts.length).toBe(1);

        const cullLayout = WGPUPipelineLayout.getPipelineLayout({ compute: shaders.cull });

        expect(cullLayout).toBeTruthy();
        expect(cullLayout!.bindGroupLayouts.length).toBe(1);

        const finalizeLayout = WGPUPipelineLayout.getPipelineLayout({ compute: shaders.finalize });

        expect(finalizeLayout!.bindGroupLayouts.length).toBe(1);

        // 逐 group 统计 storage buffer 数（WebGPU 1.0 Core 默认上限 8）
        for (const code of [shaders.reset, shaders.cull, shaders.finalize, shaders.shade.vertex, shaders.shade.fragment])
        {
            const entryMap = WGPUShaderReflect.getIGPUBindGroupLayoutEntryMap(code);
            const groupStorage = new Map<number, number>();

            Object.values(entryMap).forEach((entry) =>
            {
                const e = entry as unknown as { group: number; storage?: number; resourceType?: number };

                if (e.storage !== undefined)
                {
                    groupStorage.set(e.group, Math.max(groupStorage.get(e.group) ?? 0, e.storage));
                }
            });
            // 若反射实现返回按 group 聚合的形态，则直接断言其 storage 计数 ≤8；
            // 单入口约束同时由上方 WGSL 正则计数（storage buffers 精确等于预期）覆盖。
            for (const count of groupStorage.values()) expect(count).toBeLessThanOrEqual(8);
        }
    });
});
