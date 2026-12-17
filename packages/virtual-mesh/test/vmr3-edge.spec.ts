import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { crc32, parseVgc } from '../src/format/vgc-format';
import { decodeVmr3 as decodeVmr3Runtime } from '../src/format/vmr3-decoder';
import { decodeVtc1 } from '../src/format/vtc1';
import { parseVwp1 } from '../src/world/vwp1-format';
import {
    VMR3_HEADER_BYTES,
    decodeVmr3 as decodeVmr3Offline,
    encodeVmr3,
    verifyVmr3Structure,
    vmr3Crc32,
} from '../../../tools/vgm-offline/vmr3-codec.mjs';
import { encodeVgc1 } from '../../../tools/vgm-offline/vgc-codec.mjs';
import { encodeVtc1 } from '../../../tools/vgm-offline/vtc1.mjs';

const fixturePath = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function prng(seed: number): () => number
{
    let s = seed >>> 0 || 1;

    return (): number =>
    {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;

        return s;
    };
}

function makeData(length: number, seed: number): Uint8Array
{
    const next = prng(seed);
    const out = new Uint8Array(length);

    for (let i = 0; i < length; i++)
    {
        // 混合低频/偏移/少量噪声，模拟 VMT3 列数据
        const v = (i % 97 < 70 ? (i * 7) & 0x3f : next() & 0xff);

        out[i] = v & 0xff;
    }

    return out;
}

describe('VMR3 元数据熵压缩（#1060 Phase B）', () =>
{
    it('多尺寸/块边界往返：离线与运行时解码逐字节一致，结构校验通过，确定性', () =>
    {
        for (const len of [0, 1, 63, 64, 1000, 8192, 16384, 16385, 40000])
        {
            const raw = makeData(len, len + 17);
            const e1 = encodeVmr3(raw);
            const e2 = encodeVmr3(raw);

            expect(Buffer.compare(e1.buffer, e2.buffer)).toBe(0);
            expect(e1.stats.blockCount).toBe(len === 0 ? 0 : Math.ceil(len / 16384));
            expect(verifyVmr3Structure(e1.buffer).ok).toBe(true);
            const off = decodeVmr3Offline(e1.buffer);
            const rt = decodeVmr3Runtime(new Uint8Array(e1.buffer));

            expect(Buffer.compare(Buffer.from(off.raw), Buffer.from(raw))).toBe(0);
            expect(Buffer.compare(Buffer.from(rt), Buffer.from(raw))).toBe(0);
        }
        // 非默认 blockSize
        const raw = makeData(30000, 3);
        const e = encodeVmr3(raw, { blockSize: 4096 });

        expect(e.stats.blockCount).toBe(Math.ceil(30000 / 4096));
        expect(Buffer.compare(Buffer.from(decodeVmr3Runtime(new Uint8Array(e.buffer))), Buffer.from(raw))).toBe(0);
        // 高熵数据也保持 bit-exact（可能不缩小，由上层按大小回退 VMT3）
        const random = makeData(5000, 99);
        const er = encodeVmr3(random);

        expect(Buffer.compare(Buffer.from(decodeVmr3Runtime(new Uint8Array(er.buffer))), Buffer.from(random))).toBe(0);
    });

    it('VMR3 容器损坏/截断/非法块/版本/CRC/尾随字节均抛 VMR3 错误', () =>
    {
        const raw = makeData(7000, 5);
        const base = encodeVmr3(raw, { blockSize: 4096 }).buffer;
        const fixHeaderCrc = (b: Buffer): void =>
        {
            b.writeUInt32LE(vmr3Crc32(b, 0, 28), 28);
        };

        for (const len of [0, 1, 4, 31, 32, 33, 100, base.length - 1])
        {
            expect(() => decodeVmr3Runtime(new Uint8Array(base.subarray(0, len))), `truncate ${len}`).toThrow(/VGC1 VMR3|VMR3/);
        }
        const mut = (fn: (b: Buffer) => void, pattern: RegExp): void =>
        {
            const b = Buffer.from(base);

            fn(b);
            expect(() => decodeVmr3Runtime(new Uint8Array(b))).toThrow(pattern);
        };

        mut((b) => { b.writeUInt32LE(0x12345678, 0); }, /magic/);
        mut((b) => { b.writeUInt16LE(2, 4); fixHeaderCrc(b); }, /版本/);
        mut((b) => { b.writeUInt16LE(64, 6); fixHeaderCrc(b); }, /headerBytes/);
        mut((b) => { b.writeUInt32LE(123, 8); fixHeaderCrc(b); }, /blockCount|rawBytes|rawLen/);
        mut((b) => { b.writeUInt32LE(1, 12); fixHeaderCrc(b); }, /原始载荷 CRC/);
        mut((b) => { b.writeUInt32LE(32, 16); fixHeaderCrc(b); }, /blockSize/);
        mut((b) => { b.writeUInt32LE(999, 24); fixHeaderCrc(b); }, /长度不一致/);
        mut((b) => { b[10] ^= 0x01; }, /头 CRC/);
        // 块内字段篡改（头 CRC 不变：块级校验/CRC 报错）
        const blockStart = VMR3_HEADER_BYTES;
        const rawLen = base.readUInt32LE(blockStart);
        const storedLen = base.readUInt32LE(blockStart + 4);

        expect(rawLen).toBe(4096);
        expect(storedLen).toBeGreaterThan(16);
        {
            const b = Buffer.from(base);

            b.writeUInt32LE(0, blockStart);
            expect(() => decodeVmr3Runtime(new Uint8Array(b))).toThrow(/rawLen/);
        }
        {
            const b = Buffer.from(base);

            b.writeUInt32LE(0xffff, blockStart + 4);
            expect(() => decodeVmr3Runtime(new Uint8Array(b))).toThrow(/storedLen/);
        }
        {
            const b = Buffer.from(base);

            b.writeUInt16LE(0, blockStart + 8);
            expect(() => decodeVmr3Runtime(new Uint8Array(b))).toThrow(/symCount/);
        }
        {
            const b = Buffer.from(base);

            // 翻转载荷中段（不更新 rawCrc → 终态/CRC/载荷错误均可预期）
            b[base.length - 5] ^= 0x7f;
            expect(() => decodeVmr3Runtime(new Uint8Array(b))).toThrow(/VGC1 VMR3/);
        }
        // 尾随字节
        {
            const b = Buffer.concat([base, Buffer.from([0])]);

            b.writeUInt32LE(b.length, 24);
            fixHeaderCrc(b);
            expect(() => decodeVmr3Runtime(new Uint8Array(b))).toThrow(/尾随字节/);
        }
        // 重复符号 / 频次和错误：手工构造最小 wrapper
        {
            const raw1 = Uint8Array.from([1, 2, 3]);
            const good = encodeVmr3(raw1).buffer;
            const badDup = Buffer.from(good);

            // block table starts at 32+8+2; first sym entry = sym, freq; copy first entry over second
            const t = 32 + 8 + 2;

            badDup[t + 2] = badDup[t];
            badDup[t + 3] = badDup[t + 1];
            expect(() => decodeVmr3Runtime(new Uint8Array(badDup))).toThrow(/重复符号|频次/);
        }
        // 非法编码输入
        expect(() => encodeVmr3(new Uint8Array([1]), { blockSize: 1 })).toThrow(/blockSize/);
    });

    it('确定性模糊：VMR3 / VGC1 / VTC1 / VWP1 随机损坏与截断均产生可预期错误', () =>
    {
        const cubeVgc = encodeVgc1(readFileSync(fixturePath('cube.vgm')), { pagesPerSlice: 4 }).buffer;
        const rawMeta = makeData(2000, 1234);
        const vmr3 = encodeVmr3(rawMeta, { blockSize: 512 }).buffer;
        const rgba = new Uint8Array(8 * 8 * 4);

        for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 13) & 0xff;
        const vtc1 = encodeVtc1(rgba, 8, 8, { encoding: 1, semantic: 0 }).buffer;
        const world = readFileSync(fileURLToPath(new URL('../../feng3d/examples/resources/virtual-mesh/world/world_demo.vwp1', import.meta.url)));
        const next = prng(0x1060b1060);
        const targets = [
            { name: 'VGC1', buf: cubeVgc, run: (b: Buffer) => parseVgc(new Uint8Array(b).slice().buffer as ArrayBuffer), prefix: /VGC1|VMR3/ },
            { name: 'VMR3', buf: vmr3, run: (b: Buffer) => decodeVmr3Runtime(new Uint8Array(b)), prefix: /VMR3/ },
            { name: 'VTC1', buf: vtc1, run: (b: Buffer) => decodeVtc1(new Uint8Array(b)), prefix: /VTC1/ },
            { name: 'VWP1', buf: world, run: (b: Buffer) => parseVwp1(new Uint8Array(b)), prefix: /VWP1/ },
        ];

        for (let iter = 0; iter < 160; iter++)
        {
            const target = targets[iter % targets.length];
            const b = Buffer.from(target.buf);
            const mode = iter % 4;

            if (mode === 0)
            {
                const flips = 1 + (next() % 6);

                for (let k = 0; k < flips; k++) b[next() % b.length] ^= 1 << (next() % 8);
            }
            else if (mode === 1)
            {
                const cut = next() % b.length;
                const cutBuf = b.subarray(0, cut);
                let thrown: unknown = null;

                try
                {
                    target.run(cutBuf);
                }
                catch (err)
                {
                    thrown = err;
                }
                expect(thrown, `${target.name} iter ${iter} cut ${cut} 应抛错`).toBeInstanceOf(Error);
                expect((thrown as Error).message, `${target.name} iter ${iter} cut ${cut}`).toMatch(/VGC1|VMR3|VTC1|VWP1|VGS1|magic|截断|越界|非法|不支持|不一致/);
                continue;
            }
            else if (mode === 2)
            {
                // 篡改头字段并修复头 CRC（VGC1/VMR3/VTC1 各自头 CRC 位置）
                if (target.name === 'VGC1')
                {
                    const off = [8, 12, 16, 20, 24, 56, 60, 152, 156][next() % 9];

                    b.writeUInt32LE(next() & 0x7fffffff, off);
                    b.writeUInt32LE(crc32(b, 0, 248), 248);
                }
                else if (target.name === 'VMR3')
                {
                    b.writeUInt32LE(next() & 0x7fffffff, 8 + (next() % 4) * 4);
                    b.writeUInt32LE(vmr3Crc32(b, 0, 28), 28);
                }
                else if (target.name === 'VTC1')
                {
                    b.writeUInt32LE(next() & 0x7fffffff, 8 + (next() % 4) * 4);
                    b.writeUInt32LE(vtc1CrcOf(b), 60);
                }
                else
                {
                    b.writeUInt32LE(next() & 0x7fffffff, [12, 16, 20, 24, 36, 52, 68, 84, 100][next() % 9]);
                    b.writeUInt32LE(crc32(b, 0, 248), 248);
                }
            }
            else
            {
                const start = next() % b.length;
                const end = Math.min(b.length, start + 1 + (next() % 32));

                for (let j = start; j < end; j++) b[j] = next() & 0xff;
            }

            try
            {
                target.run(b);
            }
            catch (err)
            {
                expect(err, `${target.name} iter ${iter}`).toBeInstanceOf(Error);
                expect((err as Error).message, `${target.name} iter ${iter}`).toMatch(/VGC1|VMR3|VTC1|VWP1|VGS1|magic|CRC|截断|越界|非法|不支持|不一致/);
            }
        }
    });
});

function vtc1CrcOf(buf: Buffer): number
{
    let table = vtcTable;

    if (!table)
    {
        table = new Uint32Array(256);
        for (let i = 0; i < 256; i++)
        {
            let c = i;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            table[i] = c >>> 0;
        }
        vtcTable = table;
    }
    let crc = 0xffffffff;
    for (let i = 0; i < 60; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);

    return (crc ^ 0xffffffff) >>> 0;
}

let vtcTable: Uint32Array | null = null;
