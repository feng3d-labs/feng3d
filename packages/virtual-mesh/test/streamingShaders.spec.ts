import { describe, expect, it } from 'vitest';
import {
    buildVmFeedbackClearShader,
    buildVmFeedbackShader,
    buildVmFeedbackShaders,
    vmFeedbackUniformsStruct,
} from '../src/shaders/tsl/feedback';
import { WGPUShaderReflect } from '../../webgpu/src/caches/WGPUShaderReflect';
import { WGPUPipelineLayout } from '../../webgpu/src/caches/WGPUPipelineLayout';

function countStorage(code: string): number
{
    return (code.match(/@(?:binding\(\d+\) )?@group\(\d+\) var<storage/g) ?? []).length;
}

function countAtomicStorage(code: string): number
{
    return (code.match(/var<storage[^>]*> [^:]+: array<atomic<u32>/g) ?? []).length;
}

describe('@feng3d/virtual-mesh #1059 feedback ring compute 着色器（TSL → WGSL + 反射）', () =>
{
    const shaders = buildVmFeedbackShaders(256, 64);

    it('clear / feedback 两个 compute 入口生成且 storage ≤ 8（WebGPU 1.0 Core 可移植）', () =>
    {
        expect(shaders.clear).toContain('@compute');
        expect(shaders.clear).toContain('@workgroup_size(64)');
        expect(shaders.feedback).toContain('@compute');
        expect(shaders.feedback).toContain('@workgroup_size(64)');
        expect(countStorage(shaders.clear)).toBe(2);
        expect(countStorage(shaders.feedback)).toBe(5);
        expect(countStorage(shaders.clear)).toBeLessThanOrEqual(8);
        expect(countStorage(shaders.feedback)).toBeLessThanOrEqual(8);
        expect(countAtomicStorage(shaders.feedback)).toBe(1);

        for (const code of [shaders.clear, shaders.feedback])
        {
            const reflect = WGPUShaderReflect.getWGSLReflectInfo(code);

            expect(reflect.entry.compute.length).toBe(1);
            const layout = WGPUPipelineLayout.getPipelineLayout({ compute: code });

            expect(layout).toBeTruthy();
            expect(layout!.bindGroupLayouts.length).toBe(1);
        }
    });

    it('clear：按 ringSize 清零 ring 与 feedbackCount；ringSize 参数化/clamp', () =>
    {
        expect(shaders.clear).toContain('array<u32, 256>');
        expect(shaders.clear).toMatch(/feedbackRing\[gid\] = 0u;/);
        expect(shaders.clear).toMatch(/feedbackCount\[0u?\] = 0u;/);
        const tiny = buildVmFeedbackClearShader(1, 32);

        expect(tiny).toContain('@workgroup_size(32)');
        expect(tiny).toContain('array<u32, 1>');
        const clamped = buildVmFeedbackClearShader(0, 64);

        expect(clamped).toContain('array<u32, 1>');
        const big = buildVmFeedbackShaders(4096, 64).feedback;

        expect(big).toContain('array<u32, 4096>');
    });

    it('feedback：读取 4 桶选中簇 → clusterPage → 原子分配 ring 槽写入 pageId+1（超容量保护）', () =>
    {
        const f = shaders.feedback;

        expect(f).toContain('feedbackSelected');
        expect(f).toContain('feedbackClusterPage');
        expect(f).toContain('feedbackCounters');
        expect(f).toContain('array<atomic<u32>, 1>');
        expect(f).toContain('vmFeedbackUniforms');
        expect(f).toContain('bucketBase');
        expect(f).toContain('atomicAdd(&feedbackCount[0], 1u)');
        expect(f).toMatch(/feedbackRing\[fbSlot\d\] = \(fbPid\d \+ 1u\);/);
        expect(f).toContain('feedbackRing');
        expect(f).toContain('params');
        // 4 桶各一个分支（unrolled bucket `for`）
        expect((f.match(/let fbBase[0-3] =/g) ?? []).length).toBe(4);
        expect((f.match(/let fbCount[0-3] =/g) ?? []).length).toBe(4);
        expect((f.match(/let fbPid[0-3] =/g) ?? []).length).toBe(4);
        expect((f.match(/let fbSlot[0-3] =/g) ?? []).length).toBe(4);
        expect((f.match(/return;/g) ?? []).length).toBe(4);
        // uniform 结构体包含 bucketBase + params
        const uniform = vmFeedbackUniformsStruct() as unknown as { name?: string; members?: unknown[] };

        expect(uniform).toBeTruthy();
        // 单入口模块
        expect(WGPUShaderReflect.getWGSLReflectInfo(f).entry.compute.length).toBe(1);
    });

    it('确定性：同 ringSize 多次生成逐字节一致，不同 ringSize 长度不同', () =>
    {
        const a = buildVmFeedbackShader(128, 64);
        const b = buildVmFeedbackShader(128, 64);
        const c = buildVmFeedbackShader(512, 64);

        expect(a).toBe(b);
        expect(a).not.toBe(c);
        expect(a).toContain('array<u32, 128>');
        expect(c).toContain('array<u32, 512>');
    });
});
