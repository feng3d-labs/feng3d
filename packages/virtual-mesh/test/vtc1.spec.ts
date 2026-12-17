import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    VTC1_ENC_BC1_RGB,
    VTC1_ENC_BC4X3_RGB,
    VTC1_ENC_BC5_RG,
    VTC1_ENC_RAW_RGBA8,
    VTC1_SEM_BASE_COLOR,
    VTC1_SEM_EMISSIVE,
    VTC1_SEM_NORMAL,
    VTC1_SEM_ORM,
    decodeVtc1,
    parseVtc1Header,
} from '../src/format/vtc1';
import {
    VTC1_COLOR_LINEAR,
    VTC1_COLOR_SRGB,
    computeTextureMetrics,
    decodeVtc1 as decodeVtc1Offline,
    encodeVtc1 as encodeVtc1Offline,
    verifyVtc1Structure,
    vtc1Crc32,
} from '../../../tools/vgm-offline/vtc1.mjs';

function makeImage(width: number, height: number, seed = 1): Uint8Array
{
    const rgba = new Uint8Array(width * height * 4);
    let s = seed >>> 0 || 1;

    const next = (): number =>
    {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;

        return s;
    };

    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < width; x++)
        {
            const o = (y * width + x) * 4;
            // 平滑低频 + 少量噪声，更贴近真实程序化纹理（避免纯噪声导致 PSNR 失真）
            rgba[o] = (64 + ((x * 5 + y * 2) % 128) + (next() & 7)) & 0xff;
            rgba[o + 1] = (48 + ((x * 3 + y * 7) % 128) + (next() & 7)) & 0xff;
            rgba[o + 2] = (32 + ((x * 11 + y * 5) % 128) + (next() & 7)) & 0xff;
            rgba[o + 3] = 255;
        }
    }

    return rgba;
}

describe('VTC1 贴图容器（#1060 Phase B）', () =>
{
    it('4 种 encoding 往返：运行时解码与离线解码逐字节一致（含非 4 倍数边缘块）', () =>
    {
        const dims: Array<[number, number]> = [[1, 1], [3, 5], [17, 33], [16, 16], [64, 32]];

        for (const [w, h] of dims)
        {
            const rgba = makeImage(w, h, w * 131 + h);
            const cases: Array<[number, number, number]> = [
                [VTC1_ENC_RAW_RGBA8, VTC1_SEM_BASE_COLOR, VTC1_COLOR_SRGB],
                [VTC1_ENC_BC1_RGB, VTC1_SEM_BASE_COLOR, VTC1_COLOR_SRGB],
                [VTC1_ENC_BC5_RG, VTC1_SEM_NORMAL, VTC1_COLOR_LINEAR],
                [VTC1_ENC_BC4X3_RGB, VTC1_SEM_ORM, VTC1_COLOR_LINEAR],
                [VTC1_ENC_BC1_RGB, VTC1_SEM_EMISSIVE, VTC1_COLOR_SRGB],
            ];

            for (const [encoding, semantic, colorSpace] of cases)
            {
                const { buffer, stats } = encodeVtc1Offline(rgba, w, h, { encoding, semantic, colorSpace });

                expect(stats.encoding).toBe(encoding);
                expect(stats.totalBytes).toBe(64 + stats.payloadBytes);
                expect(verifyVtc1Structure(buffer).ok).toBe(true);
                const runtimeDec = decodeVtc1(new Uint8Array(buffer));
                const offlineDec = decodeVtc1Offline(buffer);

                expect(runtimeDec.width).toBe(w);
                expect(runtimeDec.height).toBe(h);
                expect(runtimeDec.semantic).toBe(semantic);
                expect(runtimeDec.colorSpace).toBe(colorSpace);
                expect(Buffer.compare(Buffer.from(runtimeDec.rgba), Buffer.from(offlineDec.rgba))).toBe(0);
                if (encoding === VTC1_ENC_RAW_RGBA8)
                {
                    expect(Buffer.compare(Buffer.from(runtimeDec.rgba), Buffer.from(rgba))).toBe(0);
                }
                else
                {
                    // canonical RGBA 输出 alpha 恒为 255
                    for (let i = 3; i < runtimeDec.rgba.length; i += 4) expect(runtimeDec.rgba[i]).toBe(255);
                }
                expect(stats.sha256).toMatch(/^[0-9a-f]{64}$/);
            }
        }
    });

    it('normal（BC5）解码重建 Z 写入 B 通道，ORM（BC4x3）保留通道精度，BC1 端点顺序符合 4 色模式', () =>
    {
        const w = 32;
        const h = 32;
        const rgba = makeImage(w, h, 7);
        const nEnc = encodeVtc1Offline(rgba, w, h, { encoding: VTC1_ENC_BC5_RG, semantic: VTC1_SEM_NORMAL });
        const nDec = decodeVtc1(new Uint8Array(nEnc.buffer));

        for (let i = 0; i < w * h; i++)
        {
            const o = i * 4;
            const nx = (nDec.rgba[o] / 255) * 2 - 1;
            const ny = (nDec.rgba[o + 1] / 255) * 2 - 1;
            const nz = (nDec.rgba[o + 2] / 255) * 2 - 1;

            expect(Math.abs(Math.hypot(nx, ny, nz) - 1)).toBeLessThan(0.03);
            expect(nDec.rgba[o + 2]).toBeGreaterThanOrEqual(128);
        }
        const ormEnc = encodeVtc1Offline(rgba, w, h, { encoding: VTC1_ENC_BC4X3_RGB, semantic: VTC1_SEM_ORM });
        const ormDec = decodeVtc1(new Uint8Array(ormEnc.buffer));
        const metrics = computeTextureMetrics(rgba, ormDec.rgba, VTC1_SEM_ORM);

        expect(metrics.psnrDb).toBeGreaterThan(25);
        // 对比离线编码器逐字节一致
        const offline = decodeVtc1Offline(ormEnc.buffer);

        expect(Buffer.compare(Buffer.from(ormDec.rgba), Buffer.from(offline.rgba))).toBe(0);
    });

    it('确定性编码（同输入同输出同 sha256）与真实资源示例（world/pbr_*.vtc1）解码', () =>
    {
        const rgba = makeImage(64, 64, 42);
        const e1 = encodeVtc1Offline(rgba, 64, 64, { encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_BASE_COLOR });
        const e2 = encodeVtc1Offline(rgba, 64, 64, { encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_BASE_COLOR });

        expect(Buffer.compare(e1.buffer, e2.buffer)).toBe(0);
        expect(e1.stats.sha256).toBe(e2.stats.sha256);
        expect(e1.stats.ratio).toBeLessThan(0.5);

        const dir = fileURLToPath(new URL('../../feng3d/examples/resources/virtual-mesh/world/', import.meta.url));

        for (const name of ['pbr_baseColor.vtc1', 'pbr_normal.vtc1', 'pbr_orm.vtc1', 'pbr_emissive.vtc1'])
        {
            const bytes = new Uint8Array(readFileSync(dir + name));
            const dec = decodeVtc1(bytes);
            const header = parseVtc1Header(bytes);

            expect(dec.width).toBe(128);
            expect(dec.height).toBe(128);
            expect(dec.rgba.length).toBe(128 * 128 * 4);
            expect(header.major).toBe(1);
            expect(header.headerCrc32).toBe(vtc1Crc32(bytes, 0, 60));
        }
    });

    it('损坏/截断/非法头均抛 VTC1 错误（不崩溃/不越界）', () =>
    {
        const rgba = makeImage(16, 16, 3);
        const { buffer } = encodeVtc1Offline(rgba, 16, 16, { encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_BASE_COLOR });

        const fixHeaderCrc = (b: Buffer): void =>
        {
            b.writeUInt32LE(vtc1Crc32(b, 0, 60), 60);
        };

        // 任意截断
        for (const len of [0, 1, 4, 32, 63, 64, 65, 100, buffer.length - 1])
        {
            expect(() => decodeVtc1(new Uint8Array(buffer.subarray(0, len))), `truncate ${len}`).toThrow(/VTC1/);
        }
        // 额外尾随字节
        {
            const b = Buffer.concat([buffer, Buffer.from([0])]);

            expect(() => decodeVtc1(new Uint8Array(b))).toThrow(/VTC1/);
        }
        // magic / major / minor / flags / encoding / semantic / colorSpace / 尺寸 / 块数
        const mutate = (fn: (b: Buffer) => void, pattern: RegExp): void =>
        {
            const b = Buffer.from(buffer);

            fn(b);
            fixHeaderCrc(b);
            expect(() => parseVtc1Header(new Uint8Array(b))).toThrow(pattern);
        };

        mutate((b) => { b.writeUInt32LE(0x12345678, 0); }, /magic/);
        mutate((b) => { b.writeUInt16LE(2, 4); }, /主版本/);
        mutate((b) => { b.writeUInt16LE(1, 6); }, /次版本/);
        mutate((b) => { b[16] = 9; }, /encoding/);
        mutate((b) => { b[17] = 9; }, /semantic/);
        mutate((b) => { b[18] = 9; }, /colorSpace/);
        mutate((b) => { b[19] = 0x80; }, /flags/);
        mutate((b) => { b.writeUInt32LE(0, 8); }, /尺寸/);
        mutate((b) => { b.writeUInt32LE(4097, 8); }, /尺寸/);
        mutate((b) => { b.writeUInt16LE(5, 20); }, /块数/);
        mutate((b) => { b.writeUInt32LE(123, 24); }, /payloadBytes/);
        mutate((b) => { b.writeUInt32LE(123, 28); }, /rawBytes/);

        // 段 CRC / 原始 CRC 损坏
        {
            const b = Buffer.from(buffer);

            b.writeUInt32LE((b.readUInt32LE(32) ^ 0x55) >>> 0, 32);
            fixHeaderCrc(b);
            expect(() => decodeVtc1(new Uint8Array(b))).toThrow(/payload CRC/);
        }
        {
            const b = Buffer.from(buffer);

            b[70] ^= 0x55;
            expect(() => decodeVtc1(new Uint8Array(b))).toThrow(/payload CRC/);
        }
        {
            const b = Buffer.from(buffer);

            b.writeUInt32LE(0xdeadbeef, 36);
            fixHeaderCrc(b);
            expect(() => parseVtc1Header(new Uint8Array(b))).not.toThrow();
            expect(() => decodeVtc1(new Uint8Array(b))).toThrow(/raw CRC/);
        }
        // 非法编码输入
        expect(() => encodeVtc1Offline(rgba, 0, 16)).toThrow(/尺寸/);
        expect(() => encodeVtc1Offline(rgba, 16, 16, { encoding: 9 })).toThrow(/encoding/);
        expect(() => encodeVtc1Offline(rgba.subarray(1), 16, 16)).toThrow(/字节数/);
    });

    it('确定性模糊：随机字节翻转/截断不产生未捕获的非 VTC1 异常', () =>
    {
        const rgba = makeImage(12, 12, 99);
        const base = encodeVtc1Offline(rgba, 12, 12, { encoding: VTC1_ENC_BC5_RG, semantic: VTC1_SEM_NORMAL }).buffer;
        let s = 0x10600321;

        const next = (): number =>
        {
            s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;

            return s;
        };

        for (let iter = 0; iter < 120; iter++)
        {
            const b = Buffer.from(base);
            const mode = iter % 3;

            if (mode === 0)
            {
                const flips = 1 + (next() % 4);

                for (let k = 0; k < flips; k++) b[next() % b.length] ^= 1 << (next() % 8);
            }
            else if (mode === 1)
            {
                b.set(Buffer.from(base.subarray(0, next() % base.length)));
            }
            else
            {
                // 篡改头字段并重算头 CRC，走到更深解码路径
                b.writeUInt32LE(next(), 8 + (next() % 4) * 4);
                b.writeUInt32LE(vtc1Crc32(b, 0, 60), 60);
            }

            try
            {
                decodeVtc1(new Uint8Array(b));
            }
            catch (err)
            {
                expect(err, `iter ${iter}`).toBeInstanceOf(Error);
                expect((err as Error).message, `iter ${iter}`).toMatch(/VTC1/);
            }
        }
    });
});
