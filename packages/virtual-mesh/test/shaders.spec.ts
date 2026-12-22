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
            ['cull', shaders.cull, 7],
            ['finalize', shaders.finalize, 3],
            ['finalizeP1', shaders.finalizeP1, 2],
            ['phase2', shaders.phase2, 5],
            ['updateOcclusionState', shaders.updateOcclusionState, 3],
            ['shade.vertex', shaders.shade.vertex, 5],
            ['shade.fragment', shaders.shade.fragment, 0],
            ['hiz.mip0', shaders.hiz.mip0, 1],
            ['hiz.reduce', shaders.hiz.reduce, 1],
            ['vis.vertex', shaders.visibility.vertex, 4],
            ['vis.depthVertex', shaders.visibility.depthVertex, 4],
            ['vis.fragment', shaders.visibility.fragment, 1],
            ['vis.resetStats', shaders.visibility.resetStats, 1],
            ['vis.classify', shaders.visibility.classify, 1],
            ['vis.resolve', shaders.visibility.resolve, 6],
            ['debug.vertex', shaders.visibility.debugVertex, 0],
            ['debug.fragment', shaders.visibility.debugFragment, 2],
            // #1061 Phase B：PBR（簇/逐三角形）/ 阴影 / 后处理 / 逐三角形剔除
            ['pbr.vertex', shaders.pbr.vertex, 5],
            ['pbr.fragment', shaders.pbr.fragment, 0],
            ['pbrTri.vertex', shaders.pbrTri.vertex, 5],
            ['pbrTri.fragment', shaders.pbrTri.fragment, 0],
            // VM Studio PBR 公平对比材质 + 屏幕空间天空
            ['studio.vertex', shaders.studio.vertex, 5],
            ['studio.fragment', shaders.studio.fragment, 0],
            ['studioSky.vertex', shaders.studioSky.vertex, 0],
            ['studioSky.fragment', shaders.studioSky.fragment, 0],
            ['shadow.vertex', shaders.shadowVertex, 4],
            ['post.vertex', shaders.post.vertex, 0],
            ['post.fragment', shaders.post.fragment, 0],
            ['gtao.vertex', shaders.gtao.vertex, 0],
            ['gtao.blurVertex', shaders.gtao.blurVertex, 0],
            ['gtao.aoFragment', shaders.gtao.aoFragment, 0],
            ['gtao.blurFragment', shaders.gtao.blurFragment, 0],
            ['triCull.reset', shaders.triCull.reset, 1],
            ['triCull.cull', shaders.triCull.cull, 7],
            ['triCull.finalize', shaders.triCull.finalize, 2],
            // #1061 Phase C：GPU 写出 DispatchIndirect 参数（簇 cull + 逐三角形 cull）
            ['clusterDispatchArgs', shaders.clusterDispatchArgs, 1],
            ['triCull.dispatchArgs', shaders.triCull.dispatchArgs, 2],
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
        expect(fragment).toContain('if ((debugMode > 4.5) && (debugMode < 5.5))');
        // 新增：遮挡调试模式 6（阶段一/补洞回选着色）
        expect(fragment).toContain('if ((debugMode > 5.5) && (debugMode < 6.5))');
        expect(vertex).toContain('let phaseFlag = (rawEntry >> 31u);');
        expect(fragment).toContain('input.vmPhase > 0.5');
    });

    it('#1061 Phase A：Hi-Z 两阶段 / 二次补洞 / Visibility Buffer / tile 分类与解析 / 调试可视化着色器均生成', () =>
    {
        const c = shaders.cull;

        // cull：尺度相对最小距离 + 阶段一 Hi-Z 遮挡（上一帧 Hi-Z 金字塔 storage buffer + cameraHistory + 状态校验 + 候选写回）
        expect(c).toContain('0.0001 * max(vmCullUniforms.params0.y, 1e-9)');
        expect(c).toContain('hizPyramid: array<f32>;');
        expect(c).toContain('occlusionState: array<u32, 4>;');
        expect(c).toContain('cameraHistory: array<vec4<f32>, 8>;');
        expect(c).toContain('atomicAdd(&counters[26], 1u)');
        expect(c).toContain('occludedCandidates[occIdx] = cid;');
        // 更新遮挡状态（phase1 有效性/尺寸/相机历史）
        expect(shaders.updateOcclusionState).toContain('atomicAdd(&counters[29], 1u)');
        expect(shaders.updateOcclusionState).toContain('cameraHistory[0u] = vmCullUniforms.viewMat[0];');
        // 阶段一间接参数
        expect(shaders.finalizeP1).toContain('indirect[1] = counters[0];');
        expect(shaders.finalizeP1).toContain('indirect[18] = 1536u;');
        // phase2：候选读取、当前帧 Hi-Z 复测、补洞回选（高 bit + 4 桶压缩 + 计数）
        expect(shaders.phase2).toContain('let p2CandCount = atomicLoad(&counters[26]);');
        expect(shaders.phase2).toContain('hizPyramid: array<f32>;');
        expect(shaders.phase2).toContain('atomicAdd(&counters[27], 1u)');
        expect(shaders.phase2).toContain('atomicAdd(&counters[28], 1u)');
        expect(shaders.phase2).toContain('| 2147483648u');

        // Hi-Z 金字塔构建（storage buffer array<f32>，头部 64 float 元数据 + 各级 maxDepth）
        expect(shaders.hiz.mip0).toContain('var hizDepth_texture: texture_depth_2d;');
        expect(shaders.hiz.mip0).toContain('hizPyramid: array<f32>;');
        expect(shaders.hiz.reduce).toContain('hizPyramid: array<f32>;');
        expect(shaders.hiz.reduce).toContain('hizSrcRow0');

        // Visibility Buffer / tile 分类 / 延迟解析 / 深度预通道
        expect(shaders.visibility.vertex).toContain('@interpolate(flat) vmVisId: u32');
        expect(shaders.visibility.fragment).toContain('-> @location(0) u32 {');
        expect(shaders.visibility.fragment).toContain('atomicAdd(&visStats[0], 1u)');
        expect(shaders.visibility.resetStats).toContain('visStats[gid] = 0u;');
        expect(shaders.visibility.depthVertex).toContain('@vertex');
        expect(shaders.visibility.classify).toContain('tileWords[tileIdx] = clsWord;');
        expect(shaders.visibility.classify).toContain('(clsCovered << 8u)');
        expect(shaders.visibility.resolve).toContain('@workgroup_size(8, 8)');
        expect(shaders.visibility.resolve).toContain('resolvedAttrs[resOutBase] = vec4<f32>(resB0, resB1, resDepth, resCavity);');
        expect(shaders.visibility.resolve).toContain('vec4<f32>(0.0, 0.0, 0.0, 0.0)');
        expect(shaders.visibility.debugVertex).toContain('@vertex');
        expect(shaders.visibility.debugFragment).toContain('if ((dbgMode == 1u))');
        expect(shaders.visibility.debugFragment).toContain('if ((dbgMode == 2u))');
        expect(shaders.visibility.debugFragment).toContain('if ((dbgMode == 3u))');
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
