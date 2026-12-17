import { afterEach, describe, expect, it } from 'vitest';
import { WGPUTexture } from '../src/caches/WGPUTexture';
import { getGPUDeviceStats } from '../src/utils/GPUDeviceStats';
import { setGpuTexturePoolEnabled } from '../src/caches/WGPUTexture';

/** 记录 writeTexture 调用的最小 mock device */
function createMockDevice()
{
    const calls: {
        destination: GPUTexelCopyTextureInfo;
        data: ArrayBufferView;
        layout: GPUTexelCopyBufferLayout;
        size: GPUExtent3D;
    }[] = [];
    const device = {
        createTexture: (descriptor: GPUTextureDescriptor) =>
        {
            const size = descriptor.size as number[];
            const texture = {
                label: descriptor.label,
                width: size[0],
                height: size[1],
                depthOrArrayLayers: size[2] ?? 1,
                format: descriptor.format ?? 'rgba8unorm',
                mipLevelCount: descriptor.mipLevelCount ?? 1,
                sampleCount: descriptor.sampleCount ?? 1,
                usage: descriptor.usage ?? 0,
                created: true,
                destroy()
                {
                    this.created = false;
                },
            };

            return texture as unknown as GPUTexture;
        },
        queue: {
            writeTexture: (
                destination: GPUTexelCopyTextureInfo,
                data: GPUAllowSharedBufferSource,
                layout: GPUTexelCopyBufferLayout,
                size: GPUExtent3D,
            ) =>
            {
                calls.push({ destination, data: data as ArrayBufferView, layout, size });
            },
        },
        features: { has: () => true },
    } as unknown as GPUDevice;

    return { device, calls };
}

describe('核心冲刺 C：压缩纹理（BC）直传上传支持', () =>
{
    afterEach(() =>
    {
        setGpuTexturePoolEnabled(false);
    });

    it('压缩格式不请求 STORAGE_BINDING / RENDER_ATTACHMENT（WebGPU 校验禁止）', () =>
    {
        for (const format of ['bc1-rgba-unorm', 'bc1-rgba-unorm-srgb', 'bc4-r-unorm', 'bc5-rg-unorm', 'bc7-rgba-unorm'])
        {
            const usage = WGPUTexture._getGPUTextureUsageFlags(format as GPUTextureFormat);

            expect(usage & GPUTextureUsage.TEXTURE_BINDING).toBeTruthy();

            expect(usage & GPUTextureUsage.COPY_DST).toBeTruthy();
            expect(usage & GPUTextureUsage.STORAGE_BINDING).toBe(0);
            expect(usage & GPUTextureUsage.RENDER_ATTACHMENT).toBe(0);
        }
        // 非压缩格式仍保留 storage/render
        const rgba = WGPUTexture._getGPUTextureUsageFlags('rgba8unorm');

        expect(rgba & GPUTextureUsage.STORAGE_BINDING).toBeTruthy();
        expect(rgba & GPUTextureUsage.RENDER_ATTACHMENT).toBeTruthy();
    });

    it('BC 压缩纹理显存按 4×4 块逐 mip 精确计（不再按 0 低估）', () =>
    {
        const fake = (format: string, width: number, height: number, mipLevelCount: number) => ({
            format,
            width,
            height,
            depthOrArrayLayers: 1,
            sampleCount: 1,
            mipLevelCount,
        }) as unknown as GPUTexture;

        // bc1 8 B/块：64×64 → 16×16 块=2048 B；mip 链 4 级：2048+512+128+32
        expect(WGPUTexture._gpuTextureBytes(fake('bc1-rgba-unorm', 64, 64, 4))).toBe(2048 + 512 + 128 + 32);
        // bc5 16 B/块：4 级 mip 翻倍
        expect(WGPUTexture._gpuTextureBytes(fake('bc5-rg-unorm', 64, 64, 4))).toBe((2048 + 512 + 128 + 32) * 2);
        // bc4x3 实际为 3 张 bc4 纹理（每张 8 B/块）
        expect(WGPUTexture._gpuTextureBytes(fake('bc4-r-unorm', 64, 64, 4)) * 3).toBe(3 * (2048 + 512 + 128 + 32));
        // 单层小尺寸（1×1 mip 仍占 1 个块）
        expect(WGPUTexture._gpuTextureBytes(fake('bc1-rgba-unorm', 1, 1, 1))).toBe(8);
    });

    it('TextureDataSource 带显式 bytesPerRow/rowsPerImage 与 mipLevel 逐层写入压缩纹理', () =>
    {
        const { device, calls } = createMockDevice();
        const levelData = new Uint8Array(256 * 4); // 4 行 × 256 B 对齐
        const texture = WGPUTexture.getInstance(device, {
            descriptor: {
                label: 'bc1-test',
                size: [16, 16, 1],
                format: 'bc1-rgba-unorm-srgb',
                mipLevelCount: 2,
                generateMipmap: false,
            },
            sources: [
                {
                    __type__: 'TextureDataSource',
                    data: levelData,
                    dataLayout: { width: 16, height: 16, bytesPerRow: 256, rowsPerImage: 4 },
                    size: [16, 16, 1],
                    mipLevel: 0,
                },
                {
                    __type__: 'TextureDataSource',
                    data: new Uint8Array(256),
                    dataLayout: { width: 8, height: 8, bytesPerRow: 256, rowsPerImage: 1 },
                    size: [8, 8, 1],
                    mipLevel: 1,
                },
            ],
        });

        // 触发创建/上传
        void texture.gpuTexture;
        expect(calls.length).toBe(2);
        expect(calls[0].destination.mipLevel).toBe(0);
        expect(calls[0].layout.bytesPerRow).toBe(256);
        expect(calls[0].layout.rowsPerImage).toBe(4);
        expect(calls[0].layout.offset).toBe(0);
        expect(calls[0].size).toEqual([16, 16, 1]);
        expect(calls[1].destination.mipLevel).toBe(1);
        expect(calls[1].layout.rowsPerImage).toBe(1);
        // 显存统计按 BC1 块精确计（16×16 + 8×8 = 16+4 块 ×8 B = 160 B）
        expect(getGPUDeviceStats(device).textureMemory).toBe(160);
        texture.destroy();
        expect(getGPUDeviceStats(device).textureMemory).toBe(0);
    });

    it('常规 RGBA8 数据源保持原 bytesPerRow/rowsPerImage 推导（未传显式值时不变）', () =>
    {
        const { device, calls } = createMockDevice();
        const data = new Uint8Array(4 * 2 * 4);
        const texture = WGPUTexture.getInstance(device, {
            descriptor: { size: [4, 2, 1], format: 'rgba8unorm' },
            sources: [{ __type__: 'TextureDataSource', data, dataLayout: { width: 4, height: 2 }, size: [4, 2, 1] }],
        });

        void texture.gpuTexture;
        expect(calls.length).toBe(1);
        expect(calls[0].layout.bytesPerRow).toBe(16);
        expect(calls[0].layout.rowsPerImage).toBe(2);
        texture.destroy();
    });
});
