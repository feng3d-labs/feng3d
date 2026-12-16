import { describe, expect, it, vi } from 'vitest';
import { readPixels } from '../src/utils/readPixels';

/**
 * #1061 Phase A：`@feng3d/webgpu` `readPixels` 多字节格式回读回归测试。
 *
 * 修复背景：原实现把对齐缓冲区拷贝为 `Uint8Array` 后调用 `bufferData.set(actualData)`，
 * 当 `bufferData` 是 `Uint32Array`/`Float32Array` 等多字节数组时，`.set(Uint8Array)` 会按元素个数
 * 写入并触发 `RangeError: offset is out of bounds`（Visibility Buffer r32uint / Hi-Z r32float 回读必需）。
 * 这里用最小 GPUDevice 替身直接驱动真实 `readPixels()` 的 copy/readback 路径，验证：
 * 1) rows 按 256 字节对齐填充、结果按真实字节视图逐行去填充；2) r32uint/r32float/rgba32float/rg16uint/
 * rgba8unorm/r8unorm 的 TypedArray 类型与元素值精确匹配；3) 缓冲 usage/size、copyTextureToBuffer 参数、
 * buffer.destroy 与提交次数正确；4) 不支持格式仍给出原有明确错误。
 */
interface CopyCall
{
    source: { texture: { format: string; label?: string }; mipLevel: number; origin: { x: number; y: number; z: number } };
    destination: { buffer: unknown; offset: number; bytesPerRow: number };
    size: [number, number];
}

interface ReadbackHarness
{
    readonly device: GPUDevice;
    readonly alignedBytesPerRow: number;
    readonly unalignedBytesPerRow: number;
    readonly bufferSize: number;
    readonly createdBuffers: { size: number; usage: number }[];
    readonly copies: CopyCall[];
    readonly submissions: unknown[][];
    readonly isDestroyed: () => boolean;
}

/**
 * 构造最小 GPUDevice 替身：按 WebGPU 对齐规则（bytesPerRow 256 对齐）填充每行数据，
 * 其余填充 0xa5 作为 padding 识别字节，供 `readPixels` 逐行提取。
 */
function makeReadbackDevice(
    width: number,
    height: number,
    bytesPerPixel: number,
    fillRow: (row: number, rowBytes: Uint8Array) => void,
): ReadbackHarness
{
    const unalignedBytesPerRow = width * bytesPerPixel;
    const alignedBytesPerRow = Math.ceil(unalignedBytesPerRow / 256) * 256;
    const bufferSize = alignedBytesPerRow * height;
    const mapped = new ArrayBuffer(bufferSize);
    const mappedBytes = new Uint8Array(mapped);

    mappedBytes.fill(0xa5);
    for (let row = 0; row < height; row++)
    {
        fillRow(row, mappedBytes.subarray(row * alignedBytesPerRow, row * alignedBytesPerRow + unalignedBytesPerRow));
    }

    const createdBuffers: { size: number; usage: number }[] = [];
    const copies: CopyCall[] = [];
    const submissions: unknown[][] = [];
    let destroyed = false;
    const fakeBuffer = {
        mapAsync: async () => undefined,
        getMappedRange: () => mapped,
        destroy: () =>
        {
            destroyed = true;
        },
    };
    const device = {
        createCommandEncoder: () => ({
            copyTextureToBuffer: (source: CopyCall['source'], destination: CopyCall['destination'], size: CopyCall['size']) =>
            {
                copies.push({ source, destination, size });
            },
            finish: () => ({ command: 'finish' }),
        }),
        createBuffer: (descriptor: { size: number; usage: number }) =>
        {
            createdBuffers.push(descriptor);

            return fakeBuffer;
        },
        queue: {
            submit: (commands: unknown[]) =>
            {
                submissions.push(commands);
            },
        },
    } as unknown as GPUDevice;

    return {
        device,
        alignedBytesPerRow,
        unalignedBytesPerRow,
        bufferSize,
        createdBuffers,
        copies,
        submissions,
        isDestroyed: () => destroyed,
    };
}

/** 把每行期望字节按目标格式写入（行起始 256 对齐，可直接用多字节视图写入）。 */
function runReadback(format: string, width: number, height: number, bytesPerPixel: number, fillRow: (row: number, rowBytes: Uint8Array) => void)
{
    const harness = makeReadbackDevice(width, height, bytesPerPixel, fillRow);
    const texture = { format } as unknown as GPUTexture;

    return { harness, promise: readPixels(harness.device, { texture, origin: [0, 0], copySize: [width, height] }) };
}

/** 取 TypedArray 的字节视图（用于逐字节断言去 padding 后的结果）。 */
function bytesOf(data: ArrayBufferView): Uint8Array
{
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

describe('@feng3d/webgpu readPixels 多字节格式回读（#1061 Phase A 回归）', () =>
{
    it('r32uint 5×3（行 20 B → 对齐 256 B）：返回 Uint32Array 且行 padding 被剥离', async () =>
    {
        const width = 5;
        const height = 3;
        const expectedWords: number[] = [];
        const expectedBytes: number[] = [];
        const { harness, promise } = runReadback('r32uint', width, height, 4, (row, rowBytes) =>
        {
            const words = new Uint32Array(rowBytes.buffer, rowBytes.byteOffset, width);

            for (let i = 0; i < width; i++)
            {
                const value = (row * 100 + i + 1) >>> 0;

                words[i] = value;
                expectedWords.push(value);
            }
            expectedBytes.push(...rowBytes);
        });
        const result = await promise;

        expect(result).toBeInstanceOf(Uint32Array);
        expect(Array.from(result as Uint32Array)).toEqual(expectedWords);
        expect(Array.from(bytesOf(result))).toEqual(expectedBytes);
        expect(harness.unalignedBytesPerRow).toBe(20);
        expect(harness.alignedBytesPerRow).toBe(256);
        expect(harness.createdBuffers[0].size).toBe(256 * height);
        expect(harness.createdBuffers[0].usage).toBe(GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
        expect(harness.copies[0].destination.bytesPerRow).toBe(256);
        expect(harness.copies[0].size).toEqual([width, height]);
        expect(harness.copies[0].source.texture.format).toBe('r32uint');
        expect(harness.submissions.length).toBe(1);
        expect(harness.isDestroyed()).toBe(true);
    });

    it('r32float 7×2（行 28 B → 对齐 256 B）：返回 Float32Array 且浮点值精确一致', async () =>
    {
        const width = 7;
        const height = 2;
        const expected: number[] = [];
        const { harness, promise } = runReadback('r32float', width, height, 4, (row, rowBytes) =>
        {
            const floats = new Float32Array(rowBytes.buffer, rowBytes.byteOffset, width);

            for (let i = 0; i < width; i++)
            {
                const value = row * 10 + i + 0.125;

                floats[i] = value;
                expected.push(value);
            }
        });
        const result = await promise;

        expect(result).toBeInstanceOf(Float32Array);
        expect(Array.from(result as Float32Array)).toEqual(expected);
        expect(harness.unalignedBytesPerRow).toBe(28);
        expect(harness.alignedBytesPerRow).toBe(256);
        expect(harness.copies[0].destination.bytesPerRow).toBe(256);
        expect(harness.isDestroyed()).toBe(true);
    });

    it('rgba32float 3×2（16 B/px，行 48 B → 对齐 256 B）：多字节+多组分回读不丢值', async () =>
    {
        const width = 3;
        const height = 2;
        const expected: number[] = [];
        const { promise } = runReadback('rgba32float', width, height, 16, (row, rowBytes) =>
        {
            const floats = new Float32Array(rowBytes.buffer, rowBytes.byteOffset, width * 4);

            for (let i = 0; i < width * 4; i++)
            {
                const value = (row + 1) * (i + 1) * 0.25 - 1;

                floats[i] = value;
                expected.push(value);
            }
        });
        const result = await promise;

        expect(result).toBeInstanceOf(Float32Array);
        expect(result.length).toBe(width * height * 4);
        expect(Array.from(result as Float32Array)).toEqual(expected);
    });

    it('rg16uint 5×2（4 B/px 双 u16）：返回 Uint16Array 且元素逐项匹配', async () =>
    {
        const width = 5;
        const height = 2;
        const expected: number[] = [];
        const { promise } = runReadback('rg16uint', width, height, 4, (row, rowBytes) =>
        {
            const values = new Uint16Array(rowBytes.buffer, rowBytes.byteOffset, width * 2);

            for (let i = 0; i < width * 2; i++)
            {
                const value = (row * 1000 + i * 3 + 7) & 0xffff;

                values[i] = value;
                expected.push(value);
            }
        });
        const result = await promise;

        expect(result).toBeInstanceOf(Uint16Array);
        expect(Array.from(result as Uint16Array)).toEqual(expected);
    });

    it('rgba8unorm 5×2（Uint8 单字节路径）与 r8unorm 65×2（跨 256 B 行边界）保持逐字节一致', async () =>
    {
        const rgbaExpected: number[] = [];
        const rgba = runReadback('rgba8unorm', 5, 2, 4, (row, rowBytes) =>
        {
            for (let i = 0; i < rowBytes.length; i++)
            {
                const value = (row * 53 + i * 11 + 1) & 0xff;

                rowBytes[i] = value;
                rgbaExpected.push(value);
            }
        });
        const rgbaResult = await rgba.promise;

        expect(rgbaResult).toBeInstanceOf(Uint8Array);
        expect(Array.from(rgbaResult as Uint8Array)).toEqual(rgbaExpected);

        const r8Expected: number[] = [];
        const r8 = runReadback('r8unorm', 65, 2, 1, (row, rowBytes) =>
        {
            for (let i = 0; i < rowBytes.length; i++)
            {
                const value = (row * 31 + i + 3) & 0xff;

                rowBytes[i] = value;
                r8Expected.push(value);
            }
        });
        const r8Result = await r8.promise;

        expect(r8.harness.alignedBytesPerRow).toBe(256);
        expect(r8Result).toBeInstanceOf(Uint8Array);
        expect(Array.from(r8Result as Uint8Array)).toEqual(r8Expected);
    });

    it('不支持/压缩格式仍抛出明确的 Unsupported texture format 错误', async () =>
    {
        const harness = makeReadbackDevice(4, 4, 4, () => undefined);
        const assertSpy = vi.spyOn(console, 'assert').mockImplementation(() => undefined);

        try
        {
            await expect(readPixels(harness.device, {
                texture: { format: 'bc7-rgba-unorm' } as unknown as GPUTexture,
                origin: [0, 0],
                copySize: [4, 4],
            })).rejects.toThrow(/Unsupported texture format/);
        }
        finally
        {
            assertSpy.mockRestore();
        }
        expect(harness.createdBuffers.length).toBe(0);
    });
});
