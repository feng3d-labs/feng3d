import { describe, expect, it } from 'vitest';
import { getVirtualMeshShaders } from '../src/shaders/tsl/index';
import { vmPbrMaterialUniformsStruct } from '../src/shaders/tsl/pbr';
import { WGPUShaderReflect } from '../../webgpu/src/caches/WGPUShaderReflect';
import { WGPUPipelineLayout } from '../../webgpu/src/caches/WGPUPipelineLayout';
import { decodeVtc1, VTC1_COLOR_SRGB } from '../src/format/vtc1';
import { createVtc1TextureData } from '../src/logic/VirtualMeshPbr';
import { encodeVtc1 } from '../../../tools/vgm-offline/vtc1.mjs';

function countStorage(code: string): number
{
    return (code.match(/@(?:binding\(\d+\) )?@group\(\d+\) var<storage/g) ?? []).length;
}

describe('VTC1 PBR 着色器与数据对象（#1060 Phase B）', () =>
{
    it('PBR TSL 生成 WGSL：5 个 storage buffer、4 组纹理采样绑定、反射可解析且绑定不冲突', () =>
    {
        const shaders = getVirtualMeshShaders();
        const pbr = shaders.pbr;

        expect(pbr.vertex).toContain('@vertex');
        expect(pbr.fragment).toContain('@fragment');
        expect(countStorage(pbr.vertex)).toBe(5);
        expect(countStorage(pbr.fragment)).toBe(0);
        expect(pbr.fragment).toContain('baseColorTexture_texture');
        expect(pbr.fragment).toContain('normalTexture_texture');
        expect(pbr.fragment).toContain('ormTexture_texture');
        expect(pbr.fragment).toContain('emissiveTexture_texture');
        expect(pbr.fragment).toContain('textureSample');
        expect(pbr.fragment).toContain('vmPbrMaterialUniforms');
        const rv = WGPUShaderReflect.getWGSLReflectInfo(pbr.vertex);
        const rf = WGPUShaderReflect.getWGSLReflectInfo(pbr.fragment);

        expect(rv.entry.vertex.length).toBeGreaterThanOrEqual(1);
        expect(rf.entry.fragment.length).toBeGreaterThanOrEqual(1);
        // 与运行时绑定布局一致的 pipeline layout 反射：vertex 0..5，fragment 0/6/7..14
        const layout = WGPUPipelineLayout.getPipelineLayout([pbr.vertex, pbr.fragment]);

        expect(layout).toBeTruthy();
        // 材质 uniform 结构体可构建
        const uniformStruct = vmPbrMaterialUniformsStruct();

        expect(uniformStruct).toBeTruthy();
    });

    it('createVtc1TextureData：VTC1 解码结果包装为 Texture 数据对象（sRGB/linear 格式与数据完整）', () =>
    {
        const rgba = new Uint8Array(8 * 8 * 4);

        for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 9 + 3) & 0xff;
        const enc = encodeVtc1(rgba, 8, 8, { encoding: 0, semantic: 0, colorSpace: VTC1_COLOR_SRGB });
        const decoded = decodeVtc1(new Uint8Array(enc.buffer));
        const tex = createVtc1TextureData(decoded, 'test-baseColor');

        expect(tex.descriptor.size).toEqual([8, 8, 1]);
        expect(tex.descriptor.format).toBe('rgba8unorm-srgb');
        expect(tex.sources?.length).toBe(1);
        const src = tex.sources![0] as { __type__: string; data: Uint8Array; size: unknown };

        expect(src.__type__).toBe('TextureDataSource');
        expect(src.data.byteLength).toBe(8 * 8 * 4);
        expect(src.size).toEqual([8, 8, 1]);
        expect(Buffer.compare(Buffer.from(src.data), Buffer.from(decoded.rgba))).toBe(0);
    });
});
