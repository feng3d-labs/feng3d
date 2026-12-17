import { describe, expect, it } from 'vitest';
import { canCanvasFormatStorage, resolveCanvasUsage } from '../src/utils/canvasUsage';

const BASE = GPUTextureUsage.COPY_SRC
    | GPUTextureUsage.COPY_DST
    | GPUTextureUsage.TEXTURE_BINDING
    | GPUTextureUsage.RENDER_ATTACHMENT;

function featureSet(...names: string[]): { has: (name: string) => boolean }
{
    const set = new Set(names);

    return { has: (name: string) => set.has(name) };
}

describe('#1061 Phase C 画布 usage 条件生成（条件 usage/format/feature）', () =>
{
    it('默认请求（未显式要求 storage）：仅基础用途，bgra8unorm 无特性也不含 STORAGE_BINDING', () =>
    {
        const res = resolveCanvasUsage({ format: 'bgra8unorm', features: featureSet() });

        expect(res.usage).toBe(BASE);
        expect(res.usage & GPUTextureUsage.STORAGE_BINDING).toBe(0);
        expect(res.storageBinding).toBe(false);
        expect(res.warnings).toEqual([]);
    });

    it('显式请求 STORAGE_BINDING + bgra8unorm + 支持 bgra8unorm-storage：保留该用途', () =>
    {
        const res = resolveCanvasUsage({
            format: 'bgra8unorm',
            features: featureSet('bgra8unorm-storage'),
            requestedUsage: GPUTextureUsage.STORAGE_BINDING,
        });

        expect(res.storageBinding).toBe(true);
        expect(res.usage).toBe((BASE | GPUTextureUsage.STORAGE_BINDING) >>> 0);
        expect(res.warnings).toEqual([]);
    });

    it('显式请求 STORAGE_BINDING + bgra8unorm + 无特性：剔除该位并给出 warning（移动端兼容）', () =>
    {
        const res = resolveCanvasUsage({
            format: 'bgra8unorm',
            features: featureSet(),
            requestedUsage: GPUTextureUsage.STORAGE_BINDING,
        });

        expect(res.storageBinding).toBe(false);
        expect(res.usage).toBe(BASE);
        expect(res.warnings.length).toBe(1);
        expect(res.warnings[0]).toContain('bgra8unorm-storage');
    });

    it('rgba8unorm 为 WebGPU 1.0 Core 可存储格式：显式请求时保留 STORAGE_BINDING', () =>
    {
        const res = resolveCanvasUsage({
            format: 'rgba8unorm',
            features: featureSet(),
            requestedUsage: GPUTextureUsage.STORAGE_BINDING,
        });

        expect(res.storageBinding).toBe(true);
        expect(res.warnings).toEqual([]);
        expect(canCanvasFormatStorage('rgba8unorm')).toBe(true);
    });

    it('数组形式特性列表与 Set 形式等价；其他标志位原样并集', () =>
    {
        const res = resolveCanvasUsage({
            format: 'bgra8unorm',
            features: ['bgra8unorm-storage'],
            requestedUsage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
        });

        expect(res.storageBinding).toBe(true);
        expect(res.usage).toBe((BASE | GPUTextureUsage.STORAGE_BINDING) >>> 0);
        expect(canCanvasFormatStorage('bgra8unorm-srgb', ['bgra8unorm-storage'])).toBe(false);
    });
});
