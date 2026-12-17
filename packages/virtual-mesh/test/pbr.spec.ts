import { describe, expect, it } from 'vitest';
import { getVirtualMeshShaders } from '../src/shaders/tsl/index';
import { vmPbrMaterialUniformsStruct } from '../src/shaders/tsl/pbr';
import { WGPUShaderReflect } from '../../webgpu/src/caches/WGPUShaderReflect';
import { WGPUPipelineLayout } from '../../webgpu/src/caches/WGPUPipelineLayout';
import { decodeVtc1, VTC1_COLOR_LINEAR, VTC1_COLOR_SRGB, VTC1_ENC_BC1_RGB, VTC1_ENC_BC4X3_RGB, VTC1_ENC_BC5_RG, VTC1_ENC_RAW_RGBA8, VTC1_SEM_BASE_COLOR, VTC1_SEM_NORMAL, VTC1_SEM_ORM } from '../src/format/vtc1';
import { createVtc1TextureData } from '../src/logic/VirtualMeshPbr';
import { uploadVtc1ToGpuTexture } from '../src/GPU/texture-upload';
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

    it('uploadVtc1ToGpuTexture：BC1 直传（BC feature）/ CPU 解码回退（sRGB/linear/BC5/BC4x3/RAW）/ 行 256B 对齐与 dispose', () =>
    {
        const prevUsage = (globalThis as unknown as { GPUTextureUsage?: unknown }).GPUTextureUsage;

        (globalThis as unknown as { GPUTextureUsage: unknown }).GPUTextureUsage = {
            TEXTURE_BINDING: 4,
            COPY_DST: 2,
            STORAGE_BINDING: 8,
        };
        try
        {
            const makeDevice = (features: string[]): { device: GPUDevice; created: Array<{ desc: { format?: string; size?: unknown }; destroyed: boolean }>; writes: Array<{ data: Uint8Array; layout: unknown; size: unknown }> } =>
            {
                const created: Array<{ desc: { format?: string; size?: unknown }; destroyed: boolean }> = [];
                const writes: Array<{ data: Uint8Array; layout: unknown; size: unknown }> = [];
                const device = {
                    features: new Set(features),
                    createTexture: (desc: { format?: string; size?: unknown }) =>
                    {
                        const t = { desc, destroyed: false, destroy(): void { t.destroyed = true; } };

                        created.push(t);

                        return t;
                    },
                    queue: {
                        writeTexture: (dest: unknown, data: Uint8Array, layout: unknown, size: unknown) =>
                        {
                            writes.push({ data, layout, size });
                            void dest;
                        },
                    },
                } as unknown as GPUDevice;

                return { device, created, writes };
            };
            const rgba8 = new Uint8Array(8 * 8 * 4);
            let seed = 7;

            for (let i = 0; i < rgba8.length; i++)
            {
                seed = (seed * 1103515245 + 12345) & 0x7fffffff;
                rgba8[i] = i % 4 === 3 ? 255 : seed & 0xff;
            }
            const encBc1 = encodeVtc1(rgba8, 8, 8, { encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_SRGB }).buffer;
            const encBc1Linear = encodeVtc1(rgba8, 8, 8, { encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_LINEAR }).buffer;
            const encBc5 = encodeVtc1(rgba8, 8, 8, { encoding: VTC1_ENC_BC5_RG, semantic: VTC1_SEM_NORMAL, colorSpace: VTC1_COLOR_LINEAR }).buffer;
            const encBc4x3 = encodeVtc1(rgba8, 8, 8, { encoding: VTC1_ENC_BC4X3_RGB, semantic: VTC1_SEM_ORM, colorSpace: VTC1_COLOR_LINEAR }).buffer;
            const encRaw = encodeVtc1(rgba8, 8, 8, { encoding: VTC1_ENC_RAW_RGBA8, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_SRGB }).buffer;

            // 1) BC1 + 设备支持 texture-compression-bc → 直接上传 bc1-rgba-unorm-srgb（8x8 → 2x2 块；行 16B 补齐 256B）
            {
                const { device, created, writes } = makeDevice(['texture-compression-bc']);
                const tex = uploadVtc1ToGpuTexture(device, new Uint8Array(encBc1), { label: 'bc1-srgb' });

                expect(tex.directCompressed).toBe(true);
                expect(tex.format).toBe('bc1-rgba-unorm-srgb');
                expect(tex.width).toBe(8);
                expect(tex.height).toBe(8);
                expect(tex.decodedRgbaBytes).toBe(0);
                expect(writes.length).toBe(1);
                expect(writes[0].layout).toEqual({ bytesPerRow: 256, rowsPerImage: 2 });
                expect(writes[0].size).toEqual({ width: 8, height: 8, depthOrArrayLayers: 1 });
                expect(writes[0].data.length).toBe(512);
                tex.dispose();
                expect(created[0].destroyed).toBe(true);
            }
            // 2) BC1 linear + 自定义 usage → bc1-rgba-unorm，usage 透传
            {
                const { device, created } = makeDevice(['texture-compression-bc']);
                const tex = uploadVtc1ToGpuTexture(device, new Uint8Array(encBc1Linear), { usage: 4 });

                expect(tex.format).toBe('bc1-rgba-unorm');
                expect(created[0].desc.format).toBe('bc1-rgba-unorm');
                expect(tex.header.encoding).toBe(VTC1_ENC_BC1_RGB);
            }
            // 3) preferCompressedGpuFormat=false → CPU 解码 rgba8unorm-srgb（8x8 行 32B → 补齐 256B；decodedRgbaBytes=256）
            {
                const { device, writes } = makeDevice(['texture-compression-bc']);
                const tex = uploadVtc1ToGpuTexture(device, new Uint8Array(encBc1), { preferCompressedGpuFormat: false, label: undefined });

                expect(tex.directCompressed).toBe(false);
                expect(tex.format).toBe('rgba8unorm-srgb');
                expect(tex.decodedRgbaBytes).toBe(256);
                expect(writes[0].layout).toEqual({ bytesPerRow: 256, rowsPerImage: 8 });
                expect(writes[0].data.length).toBe(256 * 8);
                tex.dispose();
            }
            // 4) 无 BC feature → 即使 BC1 也走 CPU 解码回退
            {
                const { device } = makeDevice([]);
                const tex = uploadVtc1ToGpuTexture(device, new Uint8Array(encBc1));

                expect(tex.directCompressed).toBe(false);
                expect(tex.format).toBe('rgba8unorm-srgb');
            }
            // 5) BC5 / BC4x3 / RAW 均 CPU 解码；linear 用 rgba8unorm
            {
                const { device, writes } = makeDevice(['texture-compression-bc']);
                const bc5 = uploadVtc1ToGpuTexture(device, new Uint8Array(encBc5));

                expect(bc5.directCompressed).toBe(false);
                expect(bc5.format).toBe('rgba8unorm');
                expect(bc5.header.encoding).toBe(VTC1_ENC_BC5_RG);
                const bc4x3 = uploadVtc1ToGpuTexture(device, new Uint8Array(encBc4x3));

                expect(bc4x3.format).toBe('rgba8unorm');
                expect(bc4x3.header.encoding).toBe(VTC1_ENC_BC4X3_RGB);
                const raw = uploadVtc1ToGpuTexture(device, new Uint8Array(encRaw));

                expect(raw.format).toBe('rgba8unorm-srgb');
                expect(raw.header.encoding).toBe(VTC1_ENC_RAW_RGBA8);
                expect(writes.length).toBe(3);
            }
            // 6) rowBytes 恰为 256 的整数倍（64x2 RGBA8：rowBytes=256）：不重排且按 rows>1 返回原数组；64x1 命中 rows===1 分支
            {
                const rgba64x2 = new Uint8Array(64 * 2 * 4).fill(255);
                const enc64x2 = encodeVtc1(rgba64x2, 64, 2, { encoding: VTC1_ENC_RAW_RGBA8, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_SRGB }).buffer;
                const { device, writes } = makeDevice([]);
                const tex2 = uploadVtc1ToGpuTexture(device, new Uint8Array(enc64x2));

                expect(writes[0].layout).toEqual({ bytesPerRow: 256, rowsPerImage: 2 });
                expect(writes[0].data.length).toBe(512);
                const rgba64x1 = new Uint8Array(64 * 4).fill(128);
                const enc64x1 = encodeVtc1(rgba64x1, 64, 1, { encoding: VTC1_ENC_RAW_RGBA8, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_SRGB }).buffer;
                const tex1 = uploadVtc1ToGpuTexture(device, new Uint8Array(enc64x1));

                expect(writes[1].layout).toEqual({ bytesPerRow: 256, rowsPerImage: 1 });
                expect(tex1.width).toBe(64);
                tex2.dispose();
            }
        }
        finally
        {
            (globalThis as unknown as { GPUTextureUsage?: unknown }).GPUTextureUsage = prevUsage;
        }
    });
});
