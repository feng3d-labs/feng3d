/**
 * #1060 Phase C 格式/贴图/世界包错误路径与边界补充：
 * - VMR3 解码器确定性损坏分支（rawBytes/blockCount/块头/频次表/varint/重复符号/状态/载荷截断/字节数/CRC）；
 * - VWP1 头/段/清单/资产表/贴图表/材质表/实例表/稀疏前缀错误分支与 ID 去重/UTF-8/越界；
 * - VTC1 mip 均匀块/非法尺寸/层数边界、PNG 截断/IHDR/IDAT、AVIF 指标边界；
 * - 世界静态加载器默认 fetch/HTTP 错误/资产与贴图解码失败包装/fallback 单资产回退。
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VGC1_MAGIC, crc32, parseVgc } from '../src/format/vgc-format';
import { decodeVmr3 } from '../src/format/vmr3-decoder';
import {
    VTC1_ENC_BC1_RGB,
    VTC1_ENC_BC4X3_RGB,
    VTC1_ENC_BC5_RG,
    VTC1_ENC_RAW_RGBA8,
    VTC1_SEM_BASE_COLOR,
    VTC1_SEM_NORMAL,
} from '../src/format/vtc1';
import {
    computeVtc1GpuByteLength,
    computeVtc1LevelGpuBytes,
    downsampleRgba8,
    encodeVtc1MipPayload,
    fullMipLevelCount,
    generateVtc1MipChain,
} from '../src/format/vtc1-mip';
import {
    parseVwp1,
    parseVwp1Header,
    parseVwp1Prefix,
    getVwp1AssetBootstrapRange,
    resolveVwp1SliceRange,
    resolveVwp1SliceRangeFromParsed,
} from '../src/world/vwp1-format';
import {
    createWorldAssetFetcher,
    loadVirtualWorldAsset,
    loadVirtualWorldWithFallback,
} from '../src/world/virtual-world-loader';
import { encodeVmr3 as encodeVmr3Offline, vmr3Crc32 } from '../../../tools/vgm-offline/vmr3-codec.mjs';
import { buildVwp1 } from '../../../tools/vgm-offline/vwp1-codec.mjs';
import { encodeVgc1 } from '../../../tools/vgm-offline/vgc-codec.mjs';
import { encodeVtc1 } from '../../../tools/vgm-offline/vtc1.mjs';
import {
    computeAvifMetrics,
    decodePng,
    encodePng,
} from '../../../tools/vgm-offline/avif-interop.mjs';

const testDir = dirname(fileURLToPath(import.meta.url));
const worldDemoPath = join(testDir, '..', '..', 'feng3d', 'examples', 'resources', 'virtual-mesh', 'world', 'world_demo.vwp1');
const cubeVgmPath = join(testDir, 'fixtures', 'cube.vgm');

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function readU16(bytes: Uint8Array, off: number): number
{
    return bytes[off] | (bytes[off + 1] << 8);
}

function readU32(bytes: Uint8Array, off: number): number
{
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

function writeU16(bytes: Uint8Array, off: number, value: number): void
{
    bytes[off] = value & 0xff;
    bytes[off + 1] = (value >>> 8) & 0xff;
}

function writeU32(bytes: Uint8Array, off: number, value: number): void
{
    bytes[off] = value & 0xff;
    bytes[off + 1] = (value >>> 8) & 0xff;
    bytes[off + 2] = (value >>> 16) & 0xff;
    bytes[off + 3] = (value >>> 24) & 0xff;
}

function writeU64(bytes: Uint8Array, off: number, value: number): void
{
    const lo = value >>> 0;
    const hi = Math.floor(value / 4294967296) >>> 0;

    writeU32(bytes, off, lo);
    writeU32(bytes, off + 4, hi);
}

function worldBytes(): Uint8Array
{
    const buf = readFileSync(worldDemoPath);

    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function cubeVgcBytes(): Uint8Array
{
    return encodeVgc1(readFileSync(cubeVgmPath), { pagesPerSlice: 1 }).buffer as unknown as Uint8Array;
}

function vtc1Bytes(width = 16, height = 16): Uint8Array
{
    const rgba = new Uint8Array(width * height * 4);

    for (let i = 0; i < rgba.length; i += 4)
    {
        rgba[i] = (i * 3) & 0xff;
        rgba[i + 1] = (i * 5) & 0xff;
        rgba[i + 2] = (i * 7) & 0xff;
        rgba[i + 3] = 255;
    }

    return encodeVtc1(rgba, width, height, { encoding: 1, semantic: 0, colorSpace: 0 }).buffer as unknown as Uint8Array;
}

function fixWorldHeaderCrc(bytes: Uint8Array): void
{
    writeU32(bytes, 248, crc32(bytes, 0, 248));
}

const sectionFields: Record<string, { off: string; size: string; crcOff: number }> = {
    manifest: { off: 'manifestOffset', size: 'manifestBytes', crcOff: 40 },
    assetTable: { off: 'assetTableOffset', size: 'assetTableBytes', crcOff: 56 },
    textureTable: { off: 'textureTableOffset', size: 'textureTableBytes', crcOff: 72 },
    materialTable: { off: 'materialTableOffset', size: 'materialTableBytes', crcOff: 88 },
    instanceTable: { off: 'instanceTableOffset', size: 'instanceTableBytes', crcOff: 104 },
};

function fixWorldSectionCrc(bytes: Uint8Array, name: string): void
{
    const header = parseVwp1Header(bytes.subarray(0, 256), bytes.byteLength);
    const field = sectionFields[name];
    const off = (header as unknown as Record<string, number>)[field.off];
    const size = (header as unknown as Record<string, number>)[field.size];

    writeU32(bytes, field.crcOff, crc32(bytes, off, off + size));
    fixWorldHeaderCrc(bytes);
}

function patchWorldHeader(bytes: Uint8Array, fn: (copy: Uint8Array) => void): Uint8Array
{
    const copy = new Uint8Array(bytes);

    fn(copy);
    fixWorldHeaderCrc(copy);

    return copy;
}

function tableEntries(bytes: Uint8Array, header: ReturnType<typeof parseVwp1Header>, kind: 'asset' | 'texture' | 'material' | 'instance')
{
    const offset = (header as unknown as Record<string, number>)[`${kind}TableOffset`];
    const size = (header as unknown as Record<string, number>)[`${kind}TableBytes`];
    const count = header[kind === 'asset' ? 'assetCount' : kind === 'texture' ? 'textureCount' : kind === 'material' ? 'materialCount' : 'instanceCount'];
    const typeEnum = kind === 'asset' ? 0 : kind === 'texture' ? 1 : kind === 'material' ? 2 : 3;
    const out: Array<{ idStart: number; idLen: number; f: number }> = [];
    let cur = 0;

    for (let i = 0; i < count; i++)
    {
        const idLen = readU16(bytes, offset + cur);
        const idStart = offset + cur + 2;
        const f = idStart + idLen;
        const tail = typeEnum === 2 ? 40 : 44 + (typeEnum === 3 ? 0 : 24);

        out.push({ idStart, idLen, f });
        cur += 2 + idLen + tail;
    }
    if (cur !== size) throw new Error(`table ${kind} size mismatch: ${cur} != ${size}`);

    return out;
}

function mutateEntry(bytes: Uint8Array, header: ReturnType<typeof parseVwp1Header>, kind: 'asset' | 'texture' | 'material', index: number, fn: (b: Uint8Array, entry: { idStart: number; idLen: number; f: number }) => void): Uint8Array
{
    const copy = new Uint8Array(bytes);
    const entry = tableEntries(copy, header, kind)[index];

    fn(copy, entry);
    fixWorldSectionCrc(copy, `${kind}Table`);

    return copy;
}

function makeMinimalWorld(options: { assets?: Array<{ id: string; bytes: Uint8Array }>; textures?: Array<{ id: string; bytes: Uint8Array }>; materials?: Array<Record<string, unknown>>; instances?: Array<Record<string, unknown>> } = {}): Uint8Array
{
    const vgc = cubeVgcBytes();
    const vtc = vtc1Bytes(8, 8);
    const built = buildVwp1({
        worldId: 't',
        assets: options.assets ?? [{ id: 'a', bytes: vgc }, { id: 'b', bytes: vgc }],
        textures: options.textures ?? [{ id: 't0', bytes: vtc }, { id: 't1', bytes: vtc }],
        materials: options.materials ?? [{ id: 'm0', baseColorTexture: 't0' }, { id: 'm1' }],
        instances: options.instances ?? [{ name: 'i0', asset: 'a', material: 'm0' }, { name: 'i1', asset: 'b' }],
        dedupeTextures: false,
    });

    return built.buffer as Uint8Array;
}

describe('@feng3d/virtual-mesh #1060 Phase C VMR3 解码器确定性错误分支', () =>
{
    const makeRaw = (length: number, seed = 3): Uint8Array =>
    {
        const out = new Uint8Array(length);
        let s = seed >>> 0 || 1;

        for (let i = 0; i < length; i++)
        {
            s ^= s << 13;
            s >>>= 0;
            s ^= s >>> 17;
            s ^= s << 5;
            s >>>= 0;
            out[i] = (i % 97 < 70 ? (i * 7) & 0x3f : s & 0xff) & 0xff;
        }

        return out;
    };

    const encodeWrapper = (raw: Uint8Array, blockSize = 4096): Buffer => Buffer.from(encodeVmr3Offline(raw, { blockSize }).buffer);

    const fixHeader = (b: Buffer): void =>
    {
        b.writeUInt32LE(vmr3Crc32(b, 0, 28), 28);
    };

    it('rawBytes 安全上限/压缩比上限/块数上限/块头截断', () =>
    {
        const base = encodeWrapper(makeRaw(100, 5), 64);

        // rawBytes > 128 MiB
        {
            const b = Buffer.from(base);

            b.writeUInt32LE(129 * 1024 * 1024, 8);
            fixHeader(b);
            expect(() => decodeVmr3(new Uint8Array(b))).toThrow(/rawBytes=.*超出合理上限/);
        }
        // 压缩比上限（容器极小）
        {
            const b = Buffer.alloc(32);

            b.writeUInt32LE(0x33524d56, 0);
            b.writeUInt16LE(1, 4);
            b.writeUInt16LE(32, 6);
            b.writeUInt32LE(2 * 1024 * 1024, 8);
            b.writeUInt32LE(0, 12);
            b.writeUInt32LE(64, 16);
            b.writeUInt32LE(0, 20);
            b.writeUInt32LE(32, 24);
            fixHeader(b);
            expect(() => decodeVmr3(new Uint8Array(b))).toThrow(/超出合理上限/);
        }
        // blockCount 超出容器可容纳块数
        {
            const b = Buffer.alloc(32);

            b.writeUInt32LE(0x33524d56, 0);
            b.writeUInt16LE(1, 4);
            b.writeUInt16LE(32, 6);
            b.writeUInt32LE(1024, 8);
            b.writeUInt32LE(0, 12);
            b.writeUInt32LE(64, 16);
            b.writeUInt32LE(16, 20);
            b.writeUInt32LE(32, 24);
            fixHeader(b);
            expect(() => decodeVmr3(new Uint8Array(b))).toThrow(/blockCount=16 超出容器可容纳块数/);
        }
        // 块头截断（storedBytes 声明 36，但块头需要 8 字节）
        {
            const b = Buffer.alloc(36);

            b.writeUInt32LE(0x33524d56, 0);
            b.writeUInt16LE(1, 4);
            b.writeUInt16LE(32, 6);
            b.writeUInt32LE(1, 8);
            b.writeUInt32LE(0, 12);
            b.writeUInt32LE(64, 16);
            b.writeUInt32LE(1, 20);
            b.writeUInt32LE(36, 24);
            fixHeader(b);
            expect(() => decodeVmr3(new Uint8Array(b))).toThrow(/块 0 头截断/);
        }
    });

    it('频次表：截断/重复符号/频次非法/varint 过长/频次和/状态截断', () =>
    {
        // 构造单块最小 wrapper（blockSize=64, rawBytes=4, storedLen=16）
        const makeBlockWrapper = (blockBytes: (b: Uint8Array) => void): Uint8Array =>
        {
            const b = Buffer.alloc(32 + 8 + 16);

            b.writeUInt32LE(0x33524d56, 0);
            b.writeUInt16LE(1, 4);
            b.writeUInt16LE(32, 6);
            b.writeUInt32LE(4, 8);
            b.writeUInt32LE(0, 12);
            b.writeUInt32LE(64, 16);
            b.writeUInt32LE(1, 20);
            b.writeUInt32LE(b.length, 24);
            fixHeader(b);
            b.writeUInt32LE(4, 32);
            b.writeUInt32LE(16, 36);
            blockBytes(b.subarray(40, 56));

            return new Uint8Array(b);
        };

        // 频次表截断（symCount=8 但仅 7 组符号）
        expect(() => decodeVmr3(makeBlockWrapper((blk) =>
        {
            writeU16(blk, 0, 8);
            for (let i = 0; i < 7; i++)
            {
                blk[2 + i * 2] = i + 1;
                blk[3 + i * 2] = 1;
            }
        }))).toThrow(/块 0 频次表截断/);
        // varint 过长（4 个连续字节触发 sh>21）
        expect(() => decodeVmr3(makeBlockWrapper((blk) =>
        {
            writeU16(blk, 0, 1);
            blk[2] = 1;
            blk[3] = 0x80;
            blk[4] = 0x80;
            blk[5] = 0x80;
            blk[6] = 0x80;
        }))).toThrow(/varint 过长/);
        // 重复符号
        expect(() => decodeVmr3(makeBlockWrapper((blk) =>
        {
            writeU16(blk, 0, 2);
            blk[2] = 1;
            blk[3] = 100;
            blk[4] = 1;
            blk[5] = 100;
        }))).toThrow(/重复符号/);
        // 频次为 0（f<1）
        expect(() => decodeVmr3(makeBlockWrapper((blk) =>
        {
            writeU16(blk, 0, 1);
            blk[2] = 1;
            blk[3] = 0;
        }))).toThrow(/频次越界/);
        // 频次和 != 2048
        expect(() => decodeVmr3(makeBlockWrapper((blk) =>
        {
            writeU16(blk, 0, 1);
            blk[2] = 1;
            blk[3] = 0x80;
            blk[4] = 0x08; // 1024
        }))).toThrow(/频次和 1024 != 2048/);
        // 状态截断（单符号 2048，剩余不足 16 B 状态）
        expect(() => decodeVmr3(makeBlockWrapper((blk) =>
        {
            writeU16(blk, 0, 1);
            blk[2] = 1;
            blk[3] = 0x80;
            blk[4] = 0x10; // 2048
        }))).toThrow(/状态截断/);
    });

    it('载荷截断/终态不匹配/解码字节数不一致/原始 CRC 不匹配', () =>
    {
        // 多字节载荷块：裁剪末尾字节（同步 storedLen 与 storedBytes）触发载荷截断/终态错误
        const raw = makeRaw(300, 77);
        const base = encodeWrapper(raw, 512);
        const originalStoredLen = base.readUInt32LE(36);
        let sawPayloadError = false;
        let sawTerminalError = false;

        for (let cut = 1; cut <= Math.min(40, originalStoredLen - 16); cut++)
        {
            const b = Buffer.from(base.subarray(0, base.length - cut));

            b.writeUInt32LE(originalStoredLen - cut, 36);
            b.writeUInt32LE(b.length, 24);
            fixHeader(b);
            let message = '';

            try
            {
                decodeVmr3(new Uint8Array(b));
            }
            catch (err)
            {
                message = (err as Error).message;
            }
            expect(message, `cut ${cut}`).toMatch(/VGC1 VMR3/);
            if (/载荷截断/.test(message)) sawPayloadError = true;
            if (/终态\/载荷长度不匹配/.test(message)) sawTerminalError = true;
        }
        expect(sawPayloadError || sawTerminalError).toBe(true);
        // 头部 rawBytes 比实际块 rawLen 多 1 → 解码字节数不一致
        {
            const small = encodeWrapper(Uint8Array.from([1, 2, 3, 4]), 64);
            const b = Buffer.from(small);

            b.writeUInt32LE(5, 8);
            fixHeader(b);
            expect(() => decodeVmr3(new Uint8Array(b))).toThrow(/解码字节 4 != rawBytes 5/);
        }
        // 原始载荷 CRC 不匹配
        {
            const small = encodeWrapper(makeRaw(64, 9), 64);
            const b = Buffer.from(small);

            b.writeUInt32LE((b.readUInt32LE(12) ^ 0xdeadbeef) >>> 0, 12);
            fixHeader(b);
            expect(() => decodeVmr3(new Uint8Array(b))).toThrow(/原始载荷 CRC 不匹配/);
        }
    });
});

describe('@feng3d/virtual-mesh #1060 Phase C VWP1 格式错误分支', () =>
{
    it('头部校验：短文件/magic/版本/flags/CRC/headerBytes/alignment/文件长度/u64 溢出/计数上限', () =>
    {
        const bytes = worldBytes();

        expect(() => parseVwp1(bytes.subarray(0, 255))).toThrow(/文件过短/);
        const magic = new Uint8Array(bytes);

        writeU32(magic, 0, 0x12345678);
        expect(() => parseVwp1(magic)).toThrow(/magic 不匹配/);
        const major = new Uint8Array(bytes);

        writeU16(major, 4, 2);
        expect(() => parseVwp1(major)).toThrow(/主版本不支持/);
        const minor = new Uint8Array(bytes);

        writeU16(minor, 6, 2);
        expect(() => parseVwp1(minor)).toThrow(/次版本不支持/);
        const flags = new Uint8Array(bytes);

        writeU32(flags, 8, 1);
        expect(() => parseVwp1(flags)).toThrow(/不支持的 flags/);
        const crcBad = new Uint8Array(bytes);

        crcBad[240] ^= 0xff;
        expect(() => parseVwp1(crcBad)).toThrow(/头 CRC 不匹配/);
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 124, 128)))).toThrow(/headerBytes=/);
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 128, 32)))).toThrow(/alignment=/);
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 148, readU32(bytes, 148) + 1)))).toThrow(/文件字节数不匹配/);
        // 期望文件字节数非法
        const header = bytes.subarray(0, 256);

        expect(() => parseVwp1Header(header, 0)).toThrow(/期望文件字节数非法/);
        expect(() => parseVwp1Header(header, Number.NaN)).toThrow(/期望文件字节数非法/);
        // u64 超出安全整数（manifestOffset 高位设为 0x7fffffff）
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 32, 0x7fffffff)))).toThrow(/u64 超出安全整数范围/);
        // 计数超索引范围
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 12, 0x10000)))).toThrow(/计数超出索引范围/);
    });

    it('段边界/对齐/重叠/空 manifest/越界/blob 区域/前缀过短', () =>
    {
        const bytes = worldBytes();
        const header = parseVwp1Header(bytes.subarray(0, 256), bytes.byteLength);

        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 44, readU32(bytes, 44) + 1)))).toThrow(/未按 64 B 对齐/);
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) =>
        {
            writeU64(b, 28, 64);
        }))).toThrow(/重叠或乱序/);
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 36, 0)))).toThrow(/manifest 为空/);
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 36, 0x7fffffff)))).toThrow(/段越界/);
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 108, readU32(bytes, 108) + 1)))).toThrow(/blobRegionOffset=.*未对齐/);
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 108, 0)))).toThrow(/blobRegionOffset 与表段重叠或乱序/);
        expect(() => parseVwp1(patchWorldHeader(bytes, (b) => writeU32(b, 116, readU32(bytes, 116) - 1)))).toThrow(/末尾与 fileBytes 不一致/);
        // 前缀不足以覆盖全部表
        expect(() => parseVwp1Prefix(bytes.subarray(0, 300), bytes.byteLength)).toThrow(/引导前缀过短/);
        // 稀疏前缀解析成功：资产/贴图字节不可直接读取
        const prefixEnd = Math.max(
            header.manifestOffset + header.manifestBytes,
            header.assetTableOffset + header.assetTableBytes,
            header.textureTableOffset + header.textureTableBytes,
            header.materialTableOffset + header.materialTableBytes,
            header.instanceTableOffset + header.instanceTableBytes,
        );
        const sparse = parseVwp1Prefix(bytes.subarray(0, prefixEnd), bytes.byteLength);

        expect(() => sparse.getAssetBytes('cube')).toThrow(/稀疏解析未包含资产/);
        expect(() => sparse.getTextureBytes('pbr_baseColor')).toThrow(/稀疏解析未包含贴图/);
        expect(() => sparse.getAssetBytes('missing')).toThrow(/未知资产/);
        expect(() => sparse.getTextureBytes('missing')).toThrow(/未知贴图/);
    });

    it('段 CRC / manifest UTF-8/JSON/format/计数不一致', () =>
    {
        const bytes = worldBytes();
        const header = parseVwp1Header(bytes.subarray(0, 256), bytes.byteLength);
        // 段 CRC 不匹配（篡改 manifest 首字节不更新表 CRC）
        {
            const b = new Uint8Array(bytes);

            b[header.manifestOffset] ^= 0x01;
            expect(() => parseVwp1(b)).toThrow(/manifest 段 CRC 不匹配/);
        }
        // 非法 UTF-8
        {
            const b = new Uint8Array(bytes);

            b[header.manifestOffset] = 0xff;
            fixWorldSectionCrc(b, 'manifest');
            expect(() => parseVwp1(b)).toThrow(/不是合法 UTF-8/);
        }
        // 非法 JSON
        {
            const b = new Uint8Array(bytes);

            for (let i = 0; i < 32; i++) b[header.manifestOffset + i] = 0x7b;
            fixWorldSectionCrc(b, 'manifest');
            expect(() => parseVwp1(b)).toThrow(/manifest JSON 解析失败/);
        }
        // format 不匹配（替换 ASCII 字符串等长）
        {
            const b = new Uint8Array(bytes);
            const text = Buffer.from(b.subarray(header.manifestOffset, header.manifestOffset + header.manifestBytes)).toString('utf8');
            const idx = text.indexOf('f3d-vwp1-manifest/1');
            const target = header.manifestOffset + Buffer.byteLength(text.slice(0, idx + 'f3d-vwp1-manifest/'.length));

            expect(idx).toBeGreaterThanOrEqual(0);
            b[target] = '2'.charCodeAt(0);
            fixWorldSectionCrc(b, 'manifest');
            expect(() => parseVwp1(b)).toThrow(/manifest format 不匹配/);
        }
        // 计数与表计数不一致
        {
            const b = new Uint8Array(bytes);

            writeU32(b, 12, readU32(b, 12) + 1);
            fixWorldHeaderCrc(b);
            expect(() => parseVwp1(b)).toThrow(/manifest 计数与表计数不一致/);
        }
    });

    it('资产/贴图/材质/实例表错误：非法 ID、重复 ID、UTF-8、越界、CRC/magic/尾随字节', () =>
    {
        const demo = worldBytes();
        const demoHeader = parseVwp1Header(demo.subarray(0, 256), demo.byteLength);
        const minimal = makeMinimalWorld();
        const minHeader = parseVwp1Header(minimal.subarray(0, 256), minimal.byteLength);
        // 非法 ID / 非法 UTF-8（world_demo 资产 "cube"）
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'asset', 0, (b, e) => { b[e.idStart] = 0x21; }))).toThrow(/资产 id 非法/);
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'asset', 0, (b, e) => { b[e.idStart] = 0xff; }))).toThrow(/不是合法 UTF-8/);
        // 重复资产 ID（minimal: a/b 同长）
        expect(() => parseVwp1(mutateEntry(minimal, minHeader, 'asset', 1, (b, e) => { b[e.idStart] = 'a'.charCodeAt(0); }))).toThrow(/重复资产 id：a/);
        // 资产范围非法 / 过短
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'asset', 0, (b, e) => { writeU64(b, e.f, readU32(b, e.f) + 1); }))).toThrow(/资产 cube 字节范围非法/);
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'asset', 0, (b, e) => { writeU64(b, e.f, 0); }))).toThrow(/资产 cube 字节范围非法/);
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'asset', 0, (b, e) => { writeU32(b, e.f + 8, 100); }))).toThrow(/资产 cube 长度 100 过短/);
        // 资产 CRC 不匹配（篡改 blob 内容，不更新表）
        {
            const b = new Uint8Array(demo);
            const assetEntry = tableEntries(demo, demoHeader, 'asset')[0];

            b[readU32(demo, assetEntry.f) + 100] ^= 0xff;
            expect(() => parseVwp1(b)).toThrow(/资产 cube CRC 不匹配/);
        }
        // 资产缺少 VGC1 magic（更新资产 CRC 与表 CRC）
        {
            const b = new Uint8Array(demo);
            const entry = tableEntries(demo, demoHeader, 'asset')[0];
            const offset = readU32(demo, entry.f);
            const length = readU32(demo, entry.f + 8);

            writeU32(b, offset, 0);
            writeU32(b, entry.f + 12, crc32(b, offset, offset + length));
            fixWorldSectionCrc(b, 'assetTable');
            expect(() => parseVwp1(b)).toThrow(/资产 cube 缺少 VGC1 magic/);
        }
        // 资产表尾随字节（assetTableBytes+1，重算表 CRC/头 CRC；随后表尾检查报错）
        {
            const b = new Uint8Array(demo);
            const newSize = demoHeader.assetTableBytes + 1;

            writeU32(b, 52, newSize);
            fixWorldHeaderCrc(b);
            writeU32(b, 56, crc32(b, demoHeader.assetTableOffset, demoHeader.assetTableOffset + newSize));
            fixWorldHeaderCrc(b);
            expect(() => parseVwp1(b)).toThrow(/assetTable 尾随字节/);
        }
        // 贴图表错误
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'texture', 0, (b, e) => { b[e.idStart] = 0x21; }))).toThrow(/贴图 id 非法/);
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'texture', 0, (b, e) => { b[e.idStart] = 0xff; }))).toThrow(/不是合法 UTF-8/);
        expect(() => parseVwp1(mutateEntry(minimal, minHeader, 'texture', 1, (b, e) =>
        {
            b[e.idStart] = 't'.charCodeAt(0);
            b[e.idStart + 1] = '0'.charCodeAt(0);
        }))).toThrow(/重复贴图 id：t0/);
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'texture', 0, (b, e) => { writeU64(b, e.f, readU32(b, e.f) + 1); }))).toThrow(/贴图 pbr_baseColor 字节范围非法/);
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'texture', 0, (b, e) => { writeU32(b, e.f + 8, 32); }))).toThrow(/贴图 pbr_baseColor 长度 32 过短/);
        // 贴图 CRC / magic
        {
            const b = new Uint8Array(demo);
            const entry = tableEntries(demo, demoHeader, 'texture')[0];

            b[readU32(demo, entry.f) + 80] ^= 0xff;
            expect(() => parseVwp1(b)).toThrow(/贴图 pbr_baseColor CRC 不匹配/);
        }
        {
            const b = new Uint8Array(demo);
            const entry = tableEntries(demo, demoHeader, 'texture')[0];
            const offset = readU32(demo, entry.f);
            const length = readU32(demo, entry.f + 8);

            writeU32(b, offset, 0);
            writeU32(b, entry.f + 12, crc32(b, offset, offset + length));
            fixWorldSectionCrc(b, 'textureTable');
            expect(() => parseVwp1(b)).toThrow(/贴图 pbr_baseColor 缺少 VTC1 magic/);
        }
        // 贴图表尾随字节
        {
            const b = new Uint8Array(demo);
            const newSize = demoHeader.textureTableBytes + 1;

            writeU32(b, 68, newSize);
            fixWorldHeaderCrc(b);
            writeU32(b, 72, crc32(b, demoHeader.textureTableOffset, demoHeader.textureTableOffset + newSize));
            fixWorldHeaderCrc(b);
            expect(() => parseVwp1(b)).toThrow(/textureTable 尾随字节/);
        }
        // 材质表错误
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'material', 0, (b, e) => { b[e.idStart] = 0x21; }))).toThrow(/材质 id 非法/);
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'material', 0, (b, e) => { b[e.idStart] = 0xff; }))).toThrow(/不是合法 UTF-8/);
        expect(() => parseVwp1(mutateEntry(minimal, minHeader, 'material', 1, (b, e) =>
        {
            b[e.idStart] = 'm'.charCodeAt(0);
            b[e.idStart + 1] = '0'.charCodeAt(0);
        }))).toThrow(/重复材质 id：m0/);
        expect(() => parseVwp1(mutateEntry(demo, demoHeader, 'material', 0, (b, e) => writeU16(b, e.f, 99)))).toThrow(/材质 stone_pbr 贴图索引 99 越界/);
        {
            const b = new Uint8Array(demo);
            const newSize = demoHeader.materialTableBytes + 1;

            writeU32(b, 84, newSize);
            fixWorldHeaderCrc(b);
            writeU32(b, 88, crc32(b, demoHeader.materialTableOffset, demoHeader.materialTableOffset + newSize));
            fixWorldHeaderCrc(b);
            expect(() => parseVwp1(b)).toThrow(/materialTable 尾随字节/);
        }
        // 实例表错误：资产索引/材质索引越界、材质空引用、尾随字节
        const instanceEntries = tableEntries(demo, demoHeader, 'instance');
        const instanceEntry = instanceEntries[0];

        {
            const b = new Uint8Array(demo);

            writeU16(b, instanceEntry.f, 99);
            fixWorldSectionCrc(b, 'instanceTable');
            expect(() => parseVwp1(b)).toThrow(/资产索引 99 越界/);
        }
        {
            const b = new Uint8Array(demo);

            writeU16(b, instanceEntry.f + 2, 99);
            fixWorldSectionCrc(b, 'instanceTable');
            expect(() => parseVwp1(b)).toThrow(/材质索引 99 越界/);
        }
        {
            const b = new Uint8Array(demo);

            writeU16(b, instanceEntry.f + 2, 0xffff);
            fixWorldSectionCrc(b, 'instanceTable');
            const parsed = parseVwp1(b);

            expect(parsed.instances[0].materialId).toBeNull();
        }
        {
            const b = new Uint8Array(demo);
            const newSize = demoHeader.instanceTableBytes + 1;

            writeU32(b, 100, newSize);
            fixWorldHeaderCrc(b);
            writeU32(b, 104, crc32(b, demoHeader.instanceTableOffset, demoHeader.instanceTableOffset + newSize));
            fixWorldHeaderCrc(b);
            expect(() => parseVwp1(b)).toThrow(/instanceTable 尾随字节/);
        }
        // getVwp1AssetBootstrapRange / resolveVwp1SliceRange / resolveVwp1SliceRangeFromParsed 未知资产
        const parsedDemo = parseVwp1(demo);

        expect(() => getVwp1AssetBootstrapRange(parsedDemo, 'nope', new Uint8Array(256))).toThrow(/未知资产/);
        expect(() => resolveVwp1SliceRange(parsedDemo, 'nope', 0, new Uint8Array(256))).toThrow(/未知资产/);
        expect(() => resolveVwp1SliceRangeFromParsed(parsedDemo, 'nope', 0)).toThrow(/未知资产/);
        expect(() => parsedDemo.getAssetBytes('nope')).toThrow(/未知资产/);
        expect(() => parsedDemo.getTextureBytes('nope')).toThrow(/未知贴图/);
    });
});

describe('@feng3d/virtual-mesh #1060 Phase C VTC1 mip / PNG / AVIF 边界', () =>
{
    it('mip 尺寸/层数/均匀块 BC 编码/非法载荷/下采样边界', () =>
    {
        expect(() => fullMipLevelCount(0, 4)).toThrow(/尺寸非法/);
        expect(() => fullMipLevelCount(4, -1)).toThrow(/尺寸非法/);
        expect(() => fullMipLevelCount(4.5, 4)).toThrow(/尺寸非法/);
        expect(fullMipLevelCount(1, 1)).toBe(1);
        expect(computeVtc1GpuByteLength(VTC1_ENC_BC1_RGB, 17, 9, 99)).toBeGreaterThan(0);
        expect(computeVtc1GpuByteLength(VTC1_ENC_RAW_RGBA8, 4, 4, 0)).toBe(computeVtc1LevelGpuBytes(VTC1_ENC_RAW_RGBA8, 4, 4));
        // 均匀块（全 0 / 全 255）覆盖 BC4 端点相等分支
        for (const value of [0, 255])
        {
            const rgba = new Uint8Array(4 * 4 * 4).fill(value);

            for (const encoding of [VTC1_ENC_BC1_RGB, VTC1_ENC_BC5_RG, VTC1_ENC_BC4X3_RGB])
            {
                const payload = encodeVtc1MipPayload(rgba, 4, 4, encoding);

                expect(payload.byteLength).toBe(encoding === VTC1_ENC_BC1_RGB ? 8 : encoding === VTC1_ENC_BC5_RG ? 16 : 24);
                const enc = encodeVtc1(rgba, 4, 4, {
                    encoding,
                    semantic: encoding === VTC1_ENC_BC5_RG ? VTC1_SEM_NORMAL : VTC1_SEM_BASE_COLOR,
                    colorSpace: 1,
                });
                const chain = generateVtc1MipChain(enc.buffer as Uint8Array, { maxMipLevels: 1 });

                expect(chain.mipLevelCount).toBe(1);
                expect(chain.levels.length).toBe(1);
            }
        }
        // RAW 长度非法 / 未知 encoding
        expect(() => encodeVtc1MipPayload(new Uint8Array(3), 1, 1, VTC1_ENC_RAW_RGBA8)).toThrow(/RGBA 长度非法/);
        expect(() => encodeVtc1MipPayload(new Uint8Array(16), 1, 1, 99)).toThrow(/未知 encoding/);
        // 下采样非法输入 / 尺寸
        expect(() => downsampleRgba8(new Uint8Array(3), 1, 1, 1, 1)).toThrow(/源长度非法/);
        expect(() => downsampleRgba8(new Uint8Array(16), 2, 2, 3, 1)).toThrow(/下采样尺寸非法/);
        expect(() => downsampleRgba8(new Uint8Array(16), 2, 2, 0, 1)).toThrow(/下采样尺寸非法/);
        // normal 语义 mip 链（含 normalAware=false 分支）与 sRGB RAW mip 链
        {
            const rgba = new Uint8Array(8 * 8 * 4);

            for (let i = 0; i < rgba.length; i += 4)
            {
                rgba[i] = 128;
                rgba[i + 1] = 128;
                rgba[i + 2] = 128;
                rgba[i + 3] = 255;
            }
            const normal = encodeVtc1(rgba, 8, 8, { encoding: VTC1_ENC_BC5_RG, semantic: VTC1_SEM_NORMAL, colorSpace: 1 });
            const chainA = generateVtc1MipChain(normal.buffer as Uint8Array);
            const chainB = generateVtc1MipChain(normal.buffer as Uint8Array, { normalAware: false, maxMipLevels: 99 });

            expect(chainA.mipLevelCount).toBe(4);
            expect(chainB.mipLevelCount).toBe(4);
            expect(chainA.levels[3].width).toBe(1);
            expect(chainA.levels[3].height).toBe(1);
            const raw = encodeVtc1(rgba, 8, 8, { encoding: VTC1_ENC_RAW_RGBA8, semantic: VTC1_SEM_BASE_COLOR, colorSpace: 0 });
            const chainRaw = generateVtc1MipChain(raw.buffer as Uint8Array);

            expect(chainRaw.mipLevelCount).toBe(4);
            expect(chainRaw.levels[1].payloadBytes).toBe(4 * 4 * 4);
        }
    });

    it('PNG 截断/缺少 IHDR/format/filter 与 AVIF 指标边界', () =>
    {
        const rgba = new Uint8Array(4 * 4 * 4).fill(77);
        const png = encodePng(rgba, 4, 4);

        expect(decodePng(png).rgba.length).toBe(rgba.length);
        expect(() => decodePng(new Uint8Array(4))).toThrow(/PNG magic 不匹配/);
        expect(() => decodePng(png.subarray(0, png.length - 12))).toThrow(/PNG/);
        expect(() => decodePng(png.subarray(0, 33))).toThrow(/PNG/);
        // 手工构造非法 PNG：缺 IHDR（仅 IEND）
        {
            const chunk = (type: string, data: Uint8Array): Buffer =>
            {
                const header = Buffer.alloc(4);

                header.writeUInt32BE(data.length, 0);
                const typeBytes = Buffer.from(type, 'ascii');
                const crcBody = Uint8Array.from([...typeBytes, ...data]);
                const crc = crc32(crcBody, 0, crcBody.length);

                return Buffer.concat([header, typeBytes, Buffer.from(data), Buffer.from([(crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff])]);
            };
            const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

            expect(() => decodePng(Buffer.concat([sig, chunk('IEND', new Uint8Array(0))]))).toThrow(/缺少 IHDR/);
        }
        // AVIF 指标：尺寸不一致、相同图 99、cbNull 比较通道 2
        const a = new Uint8Array(4 * 4 * 4);

        for (let i = 0; i < a.length; i++) a[i] = (i * 11) & 0xff;
        const b = new Uint8Array(a);

        b[0] ^= 0xff;
        expect(() => computeAvifMetrics(a, new Uint8Array(4), 0)).toThrow(/尺寸不一致/);
        expect(computeAvifMetrics(a, a, 0).psnrDb).toBe(99);
        expect(computeAvifMetrics(a, a, 0, { cbNull: true }).comparedChannels).toBe(2);
        expect(computeAvifMetrics(a, a, VTC1_SEM_NORMAL).normalAngMeanDeg).toBe(0);
        const diff = computeAvifMetrics(a, b, 0);

        expect(Number.isFinite(diff.psnrDb)).toBe(true);
        expect(diff.psnrDb).toBeLessThan(99);
    });
});

describe('@feng3d/virtual-mesh #1060 Phase C 世界静态加载器错误/回退', () =>
{
    it('默认 fetch 成功/HTTP 404/进度阶段/世界资产 fetcher 缺 assetId', async () =>
    {
        const bytes = worldBytes();
        const nativeFetch = globalThis.fetch;

        vi.stubGlobal('fetch', async () => new Response(bytes.slice(), { status: 200 }));
        try
        {
            const stages: string[] = [];
            const loaded = await loadVirtualWorldAsset('https://example.invalid/world_demo.vwp1', { onProgress: (s) => stages.push(s) });

            expect(loaded.stats.assetCount).toBe(3);
            expect(loaded.stats.loadedAssetCount).toBe(3);
            expect(loaded.stats.textureCount).toBe(4);
            expect(loaded.stats.textureUniqueCount).toBe(4);
            expect(loaded.textures.size).toBe(4);
            expect(loaded.assets.size).toBe(3);
            expect(stages).toContain('world-fetch');
            expect(stages).toContain('world-parse');
            expect(stages).toContain('world-assets');
            expect(stages).toContain('world-textures');
            expect(stages).toContain('world-asset:cube');
            // fetcher：缺少 #assetId 报错；带 #assetId 返回对应资产字节
            const parsed = parseVwp1(toArrayBuffer(bytes));
            const fetcher = createWorldAssetFetcher(parsed);

            await expect(fetcher('https://example.invalid/world.vwp1', undefined)).rejects.toThrow(/缺少 #assetId/);
            const fetched = await fetcher('https://example.invalid/world.vwp1#cube', undefined);

            expect(fetched.arrayBuffer.byteLength).toBe(parsed.assets[0].length);
        }
        finally
        {
            vi.stubGlobal('fetch', nativeFetch);
        }
        vi.stubGlobal('fetch', async () => new Response('nope', { status: 404 }));
        try
        {
            await expect(loadVirtualWorldAsset('https://example.invalid/missing.vwp1')).rejects.toThrow(/HTTP 404/);
        }
        finally
        {
            vi.stubGlobal('fetch', nativeFetch);
        }
    });

    it('内嵌资产加载失败/贴图解码失败包装为 VWP1 错误', async () =>
    {
        // 1) 资产：合法 VGC1 magic/版本但内部头 CRC 损坏 → loadVirtualMeshAsset 失败被包装
        const badAsset = new Uint8Array(cubeVgcBytes());

        badAsset[250] ^= 0xff;
        expect(readU32(badAsset, 0)).toBe(VGC1_MAGIC);
        const brokenWorld = makeMinimalWorld({ assets: [{ id: 'bad', bytes: badAsset }], textures: [], materials: [], instances: [] });
        const brokenBuf = toArrayBuffer(brokenWorld);

        await expect(loadVirtualWorldAsset('virtual:broken', { fetchWorld: async () => ({ arrayBuffer: brokenBuf, fetchMs: 1 }) }))
            .rejects.toThrow(/VWP1 资产 bad 加载失败/);
        // 2) 贴图：世界表 CRC 有效但 VTC1 载荷损坏 → decodeVtc1 失败被包装
        const minimal = makeMinimalWorld();
        const header = parseVwp1Header(minimal.subarray(0, 256), minimal.byteLength);
        const textureEntry = tableEntries(minimal, header, 'texture')[0];
        const mutated = new Uint8Array(minimal);
        const texOffset = readU32(minimal, textureEntry.f);
        const texLength = readU32(minimal, textureEntry.f + 8);

        mutated[texOffset + 80] ^= 0xff;
        writeU32(mutated, textureEntry.f + 12, crc32(mutated, texOffset, texOffset + texLength));
        fixWorldSectionCrc(mutated, 'textureTable');
        await expect(loadVirtualWorldAsset('virtual:texbroken', { fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(mutated), fetchMs: 1 }) }))
            .rejects.toThrow(/VWP1 贴图 t0 解码失败/);
        // 只加载元数据（loadAssets/loadTextures=false）
        const metaOnly = await loadVirtualWorldAsset('virtual:meta', {
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(minimal), fetchMs: 1 }),
            loadAssets: false,
            loadTextures: false,
        });

        expect(metaOnly.assets.size).toBe(0);
        expect(metaOnly.textures.size).toBe(0);
        expect(metaOnly.stats.assetCount).toBe(2);
        expect(metaOnly.stats.textureCount).toBe(2);
    });

    it('loadVirtualWorldWithFallback：成功返回世界；无回退地址抛原错；单资产回退成功/也失败', async () =>
    {
        const bytes = worldBytes();
        const buf = toArrayBuffer(bytes);
        const ok = await loadVirtualWorldWithFallback('virtual:ok', { fetchWorld: async () => ({ arrayBuffer: buf, fetchMs: 1 }) });

        expect(ok.kind).toBe('world');
        if (ok.kind === 'world') expect(ok.world.assets.size).toBe(3);
        // 无 fallbackAssetUrl → 原错误直接抛出
        await expect(loadVirtualWorldWithFallback('virtual:bad', {
            fetchWorld: async () =>
            {
                throw new Error('world fetch boom');
            },
        })).rejects.toThrow(/world fetch boom/);
        // 单资产静态回退成功
        const cubeVgc = cubeVgcBytes();
        const cubeVec = parseVgc(toArrayBuffer(cubeVgc));
        const fallback = await loadVirtualWorldWithFallback('virtual:bad', {
            fallbackAssetUrl: 'virtual-mesh/cube.vgc',
            fetchWorld: async () =>
            {
                throw new Error('world fetch boom');
            },
            fetchAsset: async () => ({
                arrayBuffer: toArrayBuffer(cubeVgc),
                fetchMs: 1,
            }),
        });

        expect(fallback.kind).toBe('single-asset-fallback');
        if (fallback.kind === 'single-asset-fallback')
        {
            expect(fallback.reason).toContain('world fetch boom');
            expect(fallback.assetUrl).toBe('virtual-mesh/cube.vgc');
            expect(fallback.loaded.stats.totalPages).toBe(cubeVec.header.totalPages);
        }
        // 回退也失败 → 组合错误
        await expect(loadVirtualWorldWithFallback('virtual:bad', {
            fallbackAssetUrl: 'virtual-mesh/missing.vgm',
            fetchWorld: async () =>
            {
                throw new Error('world fetch boom');
            },
            fetchAsset: async () =>
            {
                throw new Error('fallback asset boom');
            },
        })).rejects.toThrow(/单资产回退（virtual-mesh\/missing\.vgm）也失败：fallback asset boom/);
    });
});
