/**
 * #1065 Phase B —— VGC1 编解码边界与离线工具 CLI 覆盖（#1060 Phase A 已合并对象）：
 * - small_16（多页/非根/VMT3 元数据）编码往返、确定性与结构校验；
 * - `parseVgcBootstrapHeader` / `parseVgcStreaming` / `parseVgc` 的头与容器结构错误边界；
 * - RAW_PREFIX 与 VMT3 元数据损坏/不一致分支；
 * - `decodeVgcRootPage` / `decodeVgcSliceRange` / `decodeVgcPage` / `decodeVgcSlice` / `decodeAllVgcPages` 边界；
 * - VGS1 码本/页记录（合成最小输入 + 全长度截断扫描 + 构造错误记录）；
 * - `tools/vgm-offline/{pack-vgc1,verify-vgc}.mjs` CLI（成功/损坏/用法/缺失输入）。
 *
 * 不使用真实网络或大资产；夹具来自仓库内小型确定性 `.vgm`（cube / small_16）。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
    VGC1_HEADER_BYTES,
    VGC1_META_RAW_PREFIX,
    VGC1_META_VMT3,
    crc32,
    getVgcBootstrapEnd,
    parseVgc,
    parseVgcBootstrapHeader,
    parseVgcStreaming,
    type VgcParsed,
} from '../src/format/vgc-format';
import {
    decodeAllVgcPages,
    decodeVgcPage,
    decodeVgcRootPage,
    decodeVgcSlice,
    decodeVgcSliceRange,
    parseVgcCodebooks,
} from '../src/format/vgc-decode';
import { decodeAllVmz8Pages } from '../src/format/decode-pages';
import { parseVgm } from '../src/format/vgm-format';
import {
    VGS1_R4_CHUNKS,
    VGS1_RANS1_L,
    VGS1_RANS4_L,
    VGS1_RANS4_M,
    decodeVgs1PageRecord,
    parseVgs1Codebooks,
    type Vgs1CodebookSet,
} from '../src/format/vgs1-decoder';
import { encodeVgc1, verifyVgc1Structure } from '../../../tools/vgm-offline/vgc-codec.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const toolsDir = resolve(here, '../../../tools/vgm-offline');
const cubePath = join(here, 'fixtures/cube.vgm');
const small16Path = join(here, 'fixtures/small_16.vgm');

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

function readU64(buf: Buffer, off: number): number
{
    return Number(buf.readBigUInt64LE(off));
}

function writeU64(buf: Buffer, off: number, value: number): void
{
    buf.writeBigUInt64LE(BigInt(value), off);
}

/** 改写头字段并刷新头 CRC（248..252）。 */
function fixHeaderCrc(buf: Buffer): Buffer
{
    buf.writeUInt32LE(crc32(buf, 0, 248), 248);

    return buf;
}

/** 改写某段内容后刷新该段 CRC（头内对应字段）与头 CRC。 */
function refreshSectionCrc(buf: Buffer, off: number, size: number, headerCrcField: number): Buffer
{
    buf.writeUInt32LE(crc32(buf, off, off + size), headerCrcField);

    return fixHeaderCrc(buf);
}

function cloneWith(base: Buffer, mutate: (buf: Buffer) => void): Buffer
{
    const buf = Buffer.from(base);

    mutate(buf);

    return buf;
}

/** 刷新头 CRC 后改写单个头字段。 */
function mutateHeader(base: Buffer, mutate: (buf: Buffer) => void): Buffer
{
    return cloneWith(base, (buf) =>
    {
        mutate(buf);
        fixHeaderCrc(buf);
    });
}

/** 改元数据段并刷新元数据 CRC 与头 CRC。 */
function mutateMetadata(base: Buffer, vgc: VgcParsed, mutate: (buf: Buffer) => void): Buffer
{
    return cloneWith(base, (buf) =>
    {
        mutate(buf);
        refreshSectionCrc(buf, vgc.header.metadataOffset, vgc.header.metadataStoredBytes, 132);
    });
}

/** 改页目录并刷新 pageDir CRC 与头 CRC。 */
function mutatePageDir(base: Buffer, vgc: VgcParsed, mutate: (buf: Buffer) => void): Buffer
{
    return cloneWith(base, (buf) =>
    {
        mutate(buf);
        refreshSectionCrc(buf, vgc.header.pageDirOffset, vgc.header.totalPages * 32, 144);
    });
}

/** 改切片目录并刷新 sliceDir CRC 与头 CRC。 */
function mutateSliceDir(base: Buffer, vgc: VgcParsed, mutate: (buf: Buffer) => void): Buffer
{
    return cloneWith(base, (buf) =>
    {
        mutate(buf);
        refreshSectionCrc(buf, vgc.header.sliceDirOffset, vgc.header.sliceCount * 32, 140);
    });
}

/** 改 physOrder 并刷新 CRC 与头 CRC。 */
function mutatePhysOrder(base: Buffer, vgc: VgcParsed, mutate: (buf: Buffer) => void): Buffer
{
    return cloneWith(base, (buf) =>
    {
        mutate(buf);
        refreshSectionCrc(buf, vgc.header.physOrderOffset, vgc.header.physOrderBytes, 220);
    });
}

function uvarint(value: number): number[]
{
    const out: number[] = [];
    let v = value >>> 0;

    do
    {
        let b = v & 0x7f;

        v >>>= 7;
        if (v !== 0) b |= 0x80;
        out.push(b);
    } while (v !== 0);

    return out;
}

/** 构造一份最小合法 VGS1 码本：18 条 r4 流（chunk 0、2..18）单符号 freq=2048；r1 各 ctx 6 符号和 256。 */
function buildMinimalCodebook(options: { missingStream?: number; badR1Sum?: boolean } = {}): Uint8Array
{
    const bytes: number[] = [];

    for (const k of VGS1_R4_CHUNKS)
    {
        if (options.missingStream === k)
        {
            bytes.push(0); // tag=0：无该流 LUT
            continue;
        }
        // tag=1 + nSym byte=0（nSym=1）；symbol=0；freq=2048（低 7 位带高标记 + 高字节 16）
        bytes.push(1, 0, 0, 0x80, 16);
    }
    for (let ctx = 0; ctx < 6; ctx++)
    {
        bytes.push(0x3f); // 6 个符号全部出现
        const freqs = [42, 42, 42, 42, 41, 41]; // 存 f-1（f = 43*4 + 42*2 = 256）

        for (let s = 0; s < 6; s++)
        {
            const f = options.badR1Sum && ctx === 0 && s === 0 ? 41 : freqs[s];

            bytes.push(f);
        }
    }

    return Uint8Array.from(bytes);
}

function buildRecord(lens: number[], r4PayLen: number, r1PayLen: number, tail: number[] = []): Uint8Array
{
    const bytes: number[] = [0]; // cbIdx=0

    for (let k = 0; k < 20; k++) bytes.push(...uvarint(lens[k] ?? 0));
    bytes.push(...uvarint(r4PayLen));
    bytes.push(...uvarint(r1PayLen));
    bytes.push(...tail);

    return Uint8Array.from(bytes);
}

function runNodeCli(script: string, args: string[]): { status: number | null; stdout: string; stderr: string }
{
    const result = spawnSync(process.execPath, [join(toolsDir, script), ...args], {
        encoding: 'utf8',
        timeout: 60000,
    });

    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

describe('@feng3d/virtual-mesh VGC1 边界与编解码健壮性（#1065 Phase B）', () =>
{
    const cubeBytes = readFileSync(cubePath);
    const smallBytes = readFileSync(small16Path);
    const tempDirs: string[] = [];

    function makeTempDir(): string
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1065b-vgc-'));

        tempDirs.push(dir);

        return dir;
    }

    afterEach(() =>
    {
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    const cubeVgc: Buffer = encodeVgc1(cubeBytes, { pagesPerSlice: 4, verify: true }).buffer;
    const smallVgc: Buffer = encodeVgc1(smallBytes, { pagesPerSlice: 4, verify: true }).buffer;
    const smallVgcParsed: VgcParsed = parseVgc(toArrayBuffer(smallVgc));
    const smallSlicesVgc: Buffer = encodeVgc1(smallBytes, { pagesPerSlice: 1, verify: true }).buffer;
    const smallSlicesParsed: VgcParsed = parseVgc(toArrayBuffer(smallSlicesVgc));
    const cubeParsed: VgcParsed = parseVgc(toArrayBuffer(cubeVgc));
    const smallVgmParsed = parseVgm(toArrayBuffer(smallBytes));
    const smallVgmDecoded = decodeAllVmz8Pages(smallVgmParsed, toArrayBuffer(smallBytes));

    describe('small_16（多页非根 + VMT3 元数据）往返与确定性', () =>
    {
        it('编码往返：结构校验 / 确定性 / 全页 bit-exact / 分片 API 一致', () =>
        {
            const stats = encodeVgc1(smallBytes, { pagesPerSlice: 4, verify: true }).stats;

            expect(smallVgmParsed.header.totalPages).toBeGreaterThan(smallVgmParsed.header.rootPageCount);
            expect(stats.output.metadataCodec).toBe('VMT3');
            expect(stats.output.rootPages).toBe(smallVgmParsed.header.rootPageCount);
            expect(stats.output.nonRootPages).toBe(smallVgmParsed.header.totalPages - smallVgmParsed.header.rootPageCount);
            expect(stats.verify.bitExact).toBe(true);
            expect(verifyVgc1Structure(smallVgc).ok).toBe(true);
            expect(verifyVgc1Structure(Buffer.concat([smallVgc, Buffer.from([0])])).ok).toBe(false);
            expect(verifyVgc1Structure(smallVgc.subarray(0, smallVgc.length - 1)).ok).toBe(false);
            expect(verifyVgc1Structure(Buffer.from('not-a-vgc')).ok).toBe(false);
            // 确定性：同输入同参数两次编码逐字节一致
            const again = encodeVgc1(smallBytes, { pagesPerSlice: 4, verify: false }).buffer;

            expect(Buffer.compare(smallVgc, again)).toBe(0);

            const decoded = decodeAllVgcPages(smallVgcParsed, toArrayBuffer(smallVgc));

            expect(decoded.payloads.length).toBe(smallVgmDecoded.payloads.length);
            expect(decoded.totalDecodedBytes).toBe(smallVgmDecoded.totalDecodedBytes);
            for (let p = 0; p < decoded.payloads.length; p++)
            {
                expect(Buffer.compare(Buffer.from(decoded.payloads[p]), Buffer.from(smallVgmDecoded.payloads[p]))).toBe(0);
            }
            // decodeVgcSlice（整包便捷入口）与按页解码一致
            for (let s = 0; s < smallVgcParsed.sliceEntries.length; s++)
            {
                const pages = decodeVgcSlice(smallVgcParsed, toArrayBuffer(smallVgc), s);

                expect(pages.length).toBe(smallVgcParsed.sliceEntries[s].pageCount);
                for (const { pageId, payload } of pages)
                {
                    expect(Buffer.compare(Buffer.from(payload), Buffer.from(smallVgmDecoded.payloads[pageId]))).toBe(0);
                }
            }
            // 根页 + 非根页单页入口（不传 cbSet 时内部构建码本）
            for (let p = 0; p < smallVgcParsed.pageEntries.length; p++)
            {
                const page = decodeVgcPage(smallVgcParsed, toArrayBuffer(smallVgc), p);

                expect(Buffer.compare(Buffer.from(page), Buffer.from(smallVgmDecoded.payloads[p]))).toBe(0);
            }
            // parseVgcStreaming 仅用引导前缀即可还原等价索引与语义
            const header = parseVgcBootstrapHeader(new Uint8Array(smallVgc.subarray(0, VGC1_HEADER_BYTES)), smallVgc.length);
            const prefixEnd = getVgcBootstrapEnd(header);

            expect(prefixEnd).toBeLessThan(smallVgc.length);
            const streaming = parseVgcStreaming(new Uint8Array(smallVgc.subarray(0, prefixEnd)), smallVgc.length);
            const full = parseVgc(toArrayBuffer(smallVgc));

            expect(streaming.header.headerCrc32).toBe(full.header.headerCrc32);
            expect(streaming.pageEntries).toEqual(full.pageEntries);
            expect(streaming.sliceEntries).toEqual(full.sliceEntries);
            expect(streaming.physOrder).toEqual(full.physOrder);
            expect(streaming.parsed.clusters.count).toBe(full.parsed.clusters.count);
            expect(streaming.metadata.length).toBe(full.metadata.length);
        });

        it('encodeVgc1 非法输入：空/截断/非 VGM/非法 pagesPerSlice', () =>
        {
            for (const badPages of [0, -1, 1.5, Number.NaN, 65536])
            {
                expect(() => encodeVgc1(smallBytes, { pagesPerSlice: badPages }), `pagesPerSlice=${badPages}`).toThrow(/非法 pagesPerSlice/);
            }
            expect(() => encodeVgc1(Buffer.alloc(0))).toThrow();
            expect(() => encodeVgc1(Buffer.alloc(64))).toThrow(/过短|magic/);
            expect(() => encodeVgc1(smallBytes.subarray(0, smallBytes.length - 1))).toThrow();
            const badMagic = Buffer.from(smallBytes);

            badMagic.writeUInt32LE(0x12345678, 0);
            expect(() => encodeVgc1(badMagic)).toThrow(/magic/);
            // 编码进度回调（可选）：阶段顺序固定
            const stages: string[] = [];

            encodeVgc1(cubeBytes, { pagesPerSlice: 4, onProgress: (stage: string) => stages.push(stage) });
            expect(stages).toEqual(['parse', 'metadata', 'reorder', 'encode', 'container']);
        });
    });

    describe('VGC1 头/引导/容器结构错误边界', () =>
    {
        it('parseVgcBootstrapHeader：过短 / 期望总长非法 / 标志位 / pagesPerSlice', () =>
        {
            const header256 = new Uint8Array(smallVgc.subarray(0, VGC1_HEADER_BYTES));

            expect(() => parseVgcBootstrapHeader(header256.subarray(0, VGC1_HEADER_BYTES - 1), smallVgc.length)).toThrow(/文件过短/);
            expect(() => parseVgcBootstrapHeader(header256, 0)).toThrow(/期望文件字节数非法/);
            expect(() => parseVgcBootstrapHeader(header256, -1)).toThrow(/期望文件字节数非法/);
            expect(() => parseVgcBootstrapHeader(header256, Number.NaN)).toThrow(/期望文件字节数非法/);
            expect(() => parseVgcBootstrapHeader(header256, 1.5)).toThrow(/期望文件字节数非法/);
            expect(() => parseVgcBootstrapHeader(header256, smallVgc.length + 1)).toThrow(/文件字节数不匹配/);
            // 头 CRC 必须覆盖到修改后的头字段
            const noVmz8 = mutateHeader(smallVgc, (b) =>
            {
                b.writeUInt32LE(b.readUInt32LE(8) & ~16, 8);
            });

            expect(() => parseVgcBootstrapHeader(new Uint8Array(noVmz8.subarray(0, VGC1_HEADER_BYTES)), smallVgc.length)).toThrow(/VMZ8/);
            const hugePps = mutateHeader(smallVgc, (b) => { b.writeUInt32LE(0x10000, 60); });

            expect(() => parseVgcBootstrapHeader(new Uint8Array(hugePps.subarray(0, VGC1_HEADER_BYTES)), smallVgc.length)).toThrow(/pagesPerSlice/);
            // parseVgcStreaming 前缀不足 / 总长不匹配
            const prefixEnd = getVgcBootstrapEnd(smallVgcParsed.header);

            expect(() => parseVgcStreaming(new Uint8Array(smallVgc.subarray(0, prefixEnd - 1)), smallVgc.length)).toThrow(/引导前缀过短/);
            expect(() => parseVgcStreaming(new Uint8Array(smallVgc.subarray(0, prefixEnd)), smallVgc.length + 16)).toThrow(/文件字节数不匹配/);
        });

        it('parseVgc 页表/目录/顺序/合计一致性错误（刷新 CRC 后仍被结构判据拒绝）', () =>
        {
            const V = smallVgcParsed;
            const P = V.header.totalPages;
            const R = V.header.rootPageCount;
            const cases: Array<[string, Buffer, RegExp]> = [
                ['totalPages=0', mutateHeader(smallVgc, (b) => { b.writeUInt32LE(0, 16); }), /totalPages=0/],
                ['rootPageCount>totalPages', mutateHeader(smallVgc, (b) => { b.writeUInt32LE(P + 1, 20); }), /rootPageCount/],
                ['sliceCount 不一致', mutateHeader(smallVgc, (b) => { b.writeUInt32LE(V.header.sliceCount + 1, 100); }), /sliceCount/],
                ['physOrderBytes 不一致', mutateHeader(smallVgc, (b) => { b.writeUInt32LE(V.header.physOrderBytes + 4, 216); }), /physOrderBytes/],
                ['numCodebooks/blob 不一致', mutateHeader(smallVgc, (b) => { b.writeUInt32LE(0, 56); }), /numCodebooks/],
                ['页簇合计不一致', mutateHeader(smallVgc, (b) => { b.writeUInt32LE(V.header.totalClusters + 1, 12); }), /页簇数合计/],
                ['非根页压缩字节合计不一致', mutateHeader(smallVgc, (b) => { writeU64(b, 192, readU64(b, 192) + 4); }), /非根页压缩字节合计/],
                ['解码字节合计不一致', mutateHeader(smallVgc, (b) => { writeU64(b, 200, readU64(b, 200) + 4); }), /解码字节合计/],
                ['physOrder 越界', mutatePhysOrder(smallVgc, V, (b) => { b.writeUInt32LE(P, V.header.physOrderOffset); }), /超出非根页范围/],
                ['physOrder 重复', mutatePhysOrder(smallVgc, V, (b) =>
                {
                    const o = V.header.physOrderOffset;

                    b.writeUInt32LE(b.readUInt32LE(o), o + 4);
                }), /physOrder 重复/],
                ['页 clusterStart 不连续', mutatePageDir(smallVgc, V, (b) => { b.writeUInt32LE(1, V.header.pageDirOffset + 32 + 16); }), /clusterStart/],
                ['页 decodedByteSize 未对齐', mutatePageDir(smallVgc, V, (b) =>
                {
                    const o = V.header.pageDirOffset + 32;

                    b.writeUInt32LE(b.readUInt32LE(o + 12) + 1, o + 12);
                }), /decodedByteSize/],
                ['页 decodedByteSize 超 maxPageBytes', mutatePageDir(smallVgc, V, (b) =>
                {
                    const o = V.header.pageDirOffset + 32;

                    b.writeUInt32LE(V.header.maxPageBytes + 4, o + 12);
                }), /decodedByteSize/],
                ['页 pageFlags 与头不一致', mutatePageDir(smallVgc, V, (b) =>
                {
                    const o = V.header.pageDirOffset + 32;

                    b.writeUInt16LE((b.readUInt16LE(o + 26) ^ 1) & 0xffff, o + 26);
                }), /pageFlags/],
                ['根页偏移不连续', mutatePageDir(smallVgc, V, (b) =>
                {
                    writeU64(b, V.header.pageDirOffset, V.header.rootDataOffset + 4);
                }), /根页 0 偏移/],
                ['根页缺少 VMZ8 magic', cloneWith(smallVgc, (b) =>
                {
                    b.writeUInt32LE(0, V.header.rootDataOffset);
                    refreshSectionCrc(b, V.header.rootDataOffset, V.header.rootDataBytes, 148);
                }), /根页 0 缺少 VMZ8 magic/],
                ['根页字节合计不一致', mutatePageDir(smallVgc, V, (b) =>
                {
                    const o = V.header.pageDirOffset;

                    b.writeUInt32LE(b.readUInt32LE(o + 8) + 4, o + 8);
                }), /根页字节合计/],
                ['页记录偏移与游标不一致', mutatePageDir(smallVgc, V, (b) =>
                {
                    const o = V.header.pageDirOffset + 32;

                    writeU64(b, o, readU64(b, o) + 4);
                }), /记录游标/],
            ];

            for (const [name, buf, pattern] of cases)
            {
                expect(() => parseVgc(toArrayBuffer(buf)), name).toThrow(pattern);
            }
            expect(P).toBeGreaterThan(R);
            expect(V.header.sliceCount).toBeGreaterThan(0);
        });

        it('parseVgc 切片目录与切片头错误边界', () =>
        {
            const V = smallSlicesParsed;
            const s0 = V.sliceEntries[0];
            const sliceCases: Array<[string, Buffer, RegExp]> = [
                ['slice 偏移未对齐', mutateSliceDir(smallSlicesVgc, V, (b) => { writeU64(b, V.header.sliceDirOffset, s0.byteOffset + 1); }), /未对齐/],
                ['slice 与 RootData 重叠', mutateSliceDir(smallSlicesVgc, V, (b) => { writeU64(b, V.header.sliceDirOffset, V.header.rootDataOffset); }), /重叠|之前/],
                ['slice 长度过短', mutateSliceDir(smallSlicesVgc, V, (b) => { b.writeUInt32LE(16, V.header.sliceDirOffset + 8); }), /过短/],
                ['slice firstPhysRank 不一致', mutateSliceDir(smallSlicesVgc, V, (b) => { b.writeUInt32LE(1, V.header.sliceDirOffset + 12); }), /firstPhysRank/],
                ['slice pageCount 不一致', mutateSliceDir(smallSlicesVgc, V, (b) => { b.writeUInt16LE(0, V.header.sliceDirOffset + 16); }), /pageCount/],
                ['slice 记录总长不一致', cloneWith(smallSlicesVgc, (b) =>
                {
                    // 缩小 sliceDir byteLength（不刷新目录 CRC，先命中 CRC 前？——同步刷新目录与头 CRC，并把切片头 payloadBytes 视为一致后由记录总长检出）
                    const o = V.header.sliceDirOffset;

                    b.writeUInt32LE(s0.byteLength - 4, o + 8);
                    refreshSectionCrc(b, V.header.sliceDirOffset, V.header.sliceCount * 32, 140);
                }), /VGC1/],
            ];

            for (const [name, buf, pattern] of sliceCases)
            {
                expect(() => parseVgc(toArrayBuffer(buf)), name).toThrow(pattern);
            }
            // 切片头字段（parseVgc 整包路径校验）：magic / version / headerBytes / sliceIndex / firstPhysRank / pageCount / payloadBytes
            const headerFields: Array<[string, number, number, number | 'byte', RegExp]> = [
                ['magic', 0, 0, 0, /magic/],
                ['version', 4, 2, 2, /版本/],
                ['headerBytes', 6, 2, 16, /headerBytes/],
                ['sliceIndex', 8, 4, 99, /sliceIndex/],
                ['firstPhysRank', 12, 4, 99, /firstPhysRank/],
                ['pageCount', 16, 2, 0, /pageCount/],
                ['payloadBytes', 20, 4, 0, /payloadBytes/],
            ];

            for (const [name, rel, width, value, pattern] of headerFields)
            {
                const at = s0.byteOffset + rel;
                const buf = cloneWith(smallSlicesVgc, (b) =>
                {
                    if (name === 'magic')
                    {
                        b.writeUInt32LE(0xdeadbeef, at);
                    }
                    else if (width === 2) b.writeUInt16LE(value as number, at);
                    else if (width === 4) b.writeUInt32LE(value as number, at);
                    else b[at] = value as number;
                });

                expect(() => parseVgc(toArrayBuffer(buf)), `slice header ${name}`).toThrow(pattern);
            }
        });

        it('RAW_PREFIX 元数据损坏（cube）：头一致性/页表/组表/过短', () =>
        {
            const V = cubeParsed;
            const rawHeaderOff = V.header.metadataOffset;
            const pageTableOff = V.header.metadataOffset + smallVgmOffset('cubePageTable');
            const groupDirOff = V.header.metadataOffset + smallVgmOffset('cubeGroupDir');
            const deps = 1;
            const cases: Array<[string, Buffer, RegExp]> = [
                ['RAW magic 非 VGM3', mutateMetadata(cubeVgc, V, (b) => { b[V.header.metadataOffset] ^= 0xff; }), /RAW 元数据 magic 非 VGM3/],
                ['RAW 头一致性不一致', mutateMetadata(cubeVgc, V, (b) => { b.writeUInt32LE(99, rawHeaderOff + 12); }), /元数据 Header\.totalClusters/],
                ['RAW 页表与 PageDir 不一致', mutateMetadata(cubeVgc, V, (b) => { b.writeUInt32LE(4, pageTableOff + 12); }), /RAW 元数据页 0 与 PageDir 不一致/],
                ['RAW 组依赖越界', mutateMetadata(cubeVgc, V, (b) => { b.writeUInt32LE(deps + 8, groupDirOff + 8); }), /RAW 组 0 依赖越界|表越界/],
                ['RAW 组 pageId 越界', mutateMetadata(cubeVgc, V, (b) => { b.writeUInt32LE(999, groupDirOff); }), /RAW 组 0 pageId/],
            ];

            for (const [name, buf, pattern] of cases)
            {
                expect(() => parseVgc(toArrayBuffer(buf)), name).toThrow(pattern);
            }
            // metadataStoredBytes 截短到 64 B → 原始元数据过短
            const shortMeta = cloneWith(cubeVgc, (b) =>
            {
                b.writeUInt32LE(64, 80);
                b.writeUInt32LE(crc32(b, V.header.metadataOffset, V.header.metadataOffset + 64), 132);
                fixHeaderCrc(b);
            });

            expect(() => parseVgc(toArrayBuffer(shortMeta))).toThrow(/RAW 元数据过短/);
        });

        it('VMT3 元数据损坏（small_16）：头/截断/chReal/组/簇 LOD/页不一致', () =>
        {
            const V = smallVgcParsed;
            const N = V.header.totalClusters;
            const P = V.header.totalPages;
            const G = V.header.totalGroups;
            const m = V.header.metadataOffset;
            const vmt3 = m;
            const rawHeader = m + 16;
            const chRealCount = smallVgc.readUInt32LE(vmt3 + 8);

            expect(chRealCount).toBeGreaterThan(0);
            const cases: Array<[string, Buffer, RegExp]> = [
                ['VMT3 magic 错误', mutateMetadata(smallVgc, V, (b) => { b.writeUInt32LE(0, vmt3); }), /VMT3 magic/],
                ['rootTotalBytes 不一致', mutateMetadata(smallVgc, V, (b) => { b.writeUInt32LE(V.header.rootDataBytes + 8, vmt3 + 4); }), /rootTotalBytes/],
                ['chRealCount > N', mutateMetadata(smallVgc, V, (b) => { b.writeUInt32LE(N + 1, vmt3 + 8); }), /chRealCount/],
                ['原始头 magic 非 VGM3', mutateMetadata(smallVgc, V, (b) => { b.writeUInt32LE(0, rawHeader); }), /magic|VGM3/],
                ['原始头一致性不一致', mutateMetadata(smallVgc, V, (b) => { b.writeUInt32LE(P + 1, rawHeader + 16); }), /元数据 Header\.totalPages/],
                ['VMT3 头部截断', cloneWith(smallVgc, (b) =>
                {
                    b.writeUInt32LE(8, 80);
                    b.writeUInt32LE(crc32(b, m, m + 8), 132);
                    fixHeaderCrc(b);
                }), /VGC1/],
                ['VMT3 原始头截断', cloneWith(smallVgc, (b) =>
                {
                    b.writeUInt32LE(32, 80);
                    b.writeUInt32LE(crc32(b, m, m + 32), 132);
                    fixHeaderCrc(b);
                }), /VGC1/],
                ['VMT3 元数据尾部截断', cloneWith(smallVgc, (b) =>
                {
                    const stored = V.header.metadataStoredBytes - 1;

                    b.writeUInt32LE(stored, 80);
                    b.writeUInt32LE(crc32(b, m, m + stored), 132);
                    fixHeaderCrc(b);
                }), /VGC1/],
                ['VMT3 簇 LOD 超 maxLodLevel', mutateMetadata(smallVgc, V, (b) =>
                {
                    // 固定列：16+128 + pageWireBytes(4P) + 5 组列(10G) + pageDecWords(2P) + pageClCount(2P)
                    // + offDelta(2N) + c8(4N) + pageLod(P) + grpDepCount(G) → grpLod 起始
                    const grpLodOff = m + 16 + 128 + P * 4 + G * 10 + P * 4 + N * 2 + N * 4 + P + G;

                    for (let g = 0; g < G; g++) b[grpLodOff + g] = Math.min(255, V.header.maxLodLevel + 1);
                }), /lod=.*maxLodLevel|lod 越界|VMT3/],
                ['VMT3 chReal 使用数不一致', mutateMetadata(smallVgc, V, (b) =>
                {
                    b.writeUInt32LE(0, vmt3 + 8);
                }), /VGC1/],
            ];

            for (const [name, buf, pattern] of cases)
            {
                expect(() => parseVgc(toArrayBuffer(buf)), name).toThrow(pattern);
            }
            expect(V.header.metadataCodec).toBe(VGC1_META_VMT3);
            expect(cubeParsed.header.metadataCodec).toBe(VGC1_META_RAW_PREFIX);
        });
    });

    describe('VGC1 解码 API 边界', () =>
    {
        it('decodeVgcRootPage：pageId/长度/CRC 校验', () =>
        {
            const V = smallVgcParsed;
            const rootData = new Uint8Array(smallVgc.subarray(V.header.rootDataOffset, V.header.rootDataOffset + V.header.rootDataBytes));

            for (const bad of [-1, V.header.rootPageCount, 0.5, Number.NaN])
            {
                expect(() => decodeVgcRootPage(V, rootData, bad), `pageId=${bad}`).toThrow(/根页 pageId=.*越界/);
            }
            expect(() => decodeVgcRootPage(V, rootData.subarray(0, rootData.length - 1), 0)).toThrow(/RootData 字节数/);
            const corrupted = new Uint8Array(rootData);

            corrupted[0] ^= 0x01;
            expect(() => decodeVgcRootPage(V, corrupted, 0)).toThrow(/根页 0 CRC 不匹配/);
        });

        it('decodeVgcSliceRange：索引/长度/头字段/CRC/载荷 CRC/码本错误', () =>
        {
            const V = smallSlicesParsed;
            const s0 = V.sliceEntries[0];
            const bytes = new Uint8Array(smallSlicesVgc.subarray(s0.byteOffset, s0.byteOffset + s0.byteLength));

            expect(() => decodeVgcSliceRange(V, -1, bytes)).toThrow(/slice -1 不存在/);
            expect(() => decodeVgcSliceRange(V, V.sliceEntries.length, bytes)).toThrow(/不存在/);
            expect(() => decodeVgcSliceRange(V, 0, bytes.subarray(0, bytes.length - 1))).toThrow(/字节数/);
            const badMagic = new Uint8Array(bytes);

            badMagic[0] ^= 0xff;
            expect(() => decodeVgcSliceRange(V, 0, badMagic)).toThrow(/magic/);
            const badVersion = new Uint8Array(bytes);

            badVersion[4] = 2;
            expect(() => decodeVgcSliceRange(V, 0, badVersion)).toThrow(/头字段非法/);
            const badHeaderBytes = new Uint8Array(bytes);

            badHeaderBytes[6] = 64;
            expect(() => decodeVgcSliceRange(V, 0, badHeaderBytes)).toThrow(/头字段非法/);
            for (const [name, mutate] of [
                ['sliceIndex', (b: Uint8Array) => { b[8] ^= 0x01; }],
                ['firstPhysRank', (b: Uint8Array) => { b[12] ^= 0x01; }],
                ['pageCount', (b: Uint8Array) => { b[16] ^= 0x01; }],
                ['payloadBytes', (b: Uint8Array) => { b[20] ^= 0x01; }],
            ] as Array<[string, (b: Uint8Array) => void]>)
            {
                const b = new Uint8Array(bytes);

                mutate(b);
                expect(() => decodeVgcSliceRange(V, 0, b), name).toThrow(/头与目录不一致/);
            }
            const badCrc = new Uint8Array(bytes);

            badCrc[32] ^= 0x01;
            expect(() => decodeVgcSliceRange(V, 0, badCrc)).toThrow(/CRC 不匹配/);
            // 载荷 CRC 不匹配：同步刷新整 slice 目录 CRC 后由载荷 CRC 判据拒绝
            const payloadCrc = new Uint8Array(bytes);

            payloadCrc[24] ^= 0x01;
            const parsedWithUpdatedSliceCrc: VgcParsed = {
                ...V,
                sliceEntries: V.sliceEntries.map((entry, i) => (i === 0 ? { ...entry, crc32: crc32(payloadCrc) } : entry)),
            };

            expect(() => decodeVgcSliceRange(parsedWithUpdatedSliceCrc, 0, payloadCrc)).toThrow(/载荷 CRC 不匹配/);
            // 空码本集合 → 记录解码报码本索引越界
            const emptyCb: Vgs1CodebookSet = { numCodebooks: 0, codebooks: [] };

            expect(() => decodeVgcSliceRange(V, 0, bytes, emptyCb)).toThrow(/码本索引越界/);
        });

        it('decodeVgcPage / decodeVgcSlice / decodeAllVgcPages：越界与缓冲区不足', () =>
        {
            const V = smallSlicesParsed;
            const full = toArrayBuffer(smallSlicesVgc);

            for (const bad of [-1, V.pageEntries.length, 0.5, Number.NaN])
            {
                expect(() => decodeVgcPage(V, full, bad), `pageId=${bad}`).toThrow(/pageId=.*越界/);
            }
            for (const bad of [-1, V.sliceEntries.length, 0.5, Number.NaN])
            {
                expect(() => decodeVgcSlice(V, full, bad), `sliceIndex=${bad}`).toThrow(/sliceIndex=.*越界/);
            }
            // 截断到 slice 末尾之前（根页区间仍完整）：slice 越界
            const sLast = V.sliceEntries[V.sliceEntries.length - 1];

            expect(() => decodeVgcPage(V, full, V.header.totalPages - 1, parseVgcCodebooks(V)))
                .not.toThrow();
            const shortAtLastSlice = smallSlicesVgc.subarray(0, sLast.byteOffset + sLast.byteLength - 1);
            const shortBuf = toArrayBuffer(shortAtLastSlice);

            // 对截断缓冲区解码末尾 slice 的页：slice 越界（根页与前面 slice 仍可解）
            const lastSliceFirstPage = V.physOrder[sLast.firstPhysRank];
            expect(() => decodeVgcPage(V, shortBuf, lastSliceFirstPage, parseVgcCodebooks(V))).toThrow(/越界/);
            expect(() => decodeVgcSlice(V, shortBuf, V.sliceEntries.length - 1)).toThrow(/越界/);
            // decodeAllVgcPages 对缓冲区截断：根页/切片 CRC 或越界报错（不崩溃）
            const truncatedAll = smallSlicesVgc.subarray(0, V.header.rootDataOffset + 8);

            expect(() => decodeAllVgcPages(V, toArrayBuffer(truncatedAll))).toThrow();
            // cube（仅根页）全页解码
            const cubeDecoded = decodeAllVgcPages(cubeParsed, toArrayBuffer(cubeVgc));

            expect(cubeDecoded.payloads.length).toBe(1);
            expect(cubeDecoded.totalDecodedBytes).toBe(cubeParsed.pageEntries[0].decodedByteSize);
        });
    });

    describe('VGS1 码本与页记录边界（合成最小输入）', () =>
    {
        it('parseVgs1Codebooks：0 码本/全长度截断扫描/频次错误/非法参数', () =>
        {
            expect(parseVgs1Codebooks(new Uint8Array(0), 0)).toEqual({ numCodebooks: 0, codebooks: [] });
            expect(() => parseVgs1Codebooks(new Uint8Array([0]), 0)).toThrow(/多余字节/);
            for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])
            {
                expect(() => parseVgs1Codebooks(new Uint8Array(0), bad), `numCodebooks=${bad}`).toThrow(/numCodebooks/);
            }
            const blob = buildMinimalCodebook();
            const parsed = parseVgs1Codebooks(blob, 1);

            expect(parsed.numCodebooks).toBe(1);
            expect(parsed.codebooks[0].r4Luts.length).toBe(19);
            expect(parsed.codebooks[0].r4Luts[1]).toBeNull();
            expect(parsed.codebooks[0].r4Luts.every((lut, index) => (index === 1 ? lut === null : lut instanceof Uint32Array))).toBe(true);
            expect(parsed.codebooks[0].r1Lut).toBeInstanceOf(Uint32Array);
            // 任意截断长度都抛受控 VGS1 错误
            for (let cut = 0; cut < blob.length; cut++)
            {
                expect(() => parseVgs1Codebooks(blob.subarray(0, cut), 1), `cut=${cut}`).toThrow(/VGS1/);
            }
            expect(() => parseVgs1Codebooks(Uint8Array.from([...blob, 0]), 1)).toThrow(/多余字节/);
            // 单符号频次改为 0 → 频次非法
            {
                const bad = Uint8Array.from(blob);

                bad[3] = 0; // 首个流 freq 低字节
                bad[4] = 0; // freq hi = 0 → f = 0
                expect(() => parseVgs1Codebooks(bad, 1)).toThrow(/VGS1/);
            }
            // 单符号频次和不足 2048 → 频次越界/和错误
            {
                const bad = Uint8Array.from(blob);

                bad[4] = 15;
                expect(() => parseVgs1Codebooks(bad, 1)).toThrow(/频次和/);
            }
            // r1 频次和不为 256
            {
                const bad = buildMinimalCodebook({ badR1Sum: true });

                expect(() => parseVgs1Codebooks(bad, 1)).toThrow(/r1 ctx 0 频次和/);
            }
            // 所需条目数超过码本数量
            expect(() => parseVgs1Codebooks(blob, 2)).toThrow(/VGS1/);
        });

        it('decodeVgs1PageRecord：空记录/越界/截断/终态/缺失流与载荷错误', () =>
        {
            const cbSet = parseVgs1Codebooks(buildMinimalCodebook(), 1);

            // 空记录：20 条空流合法
            const empty = decodeVgs1PageRecord(buildRecord([], 0, 0), 0, buildRecord([], 0, 0).length, cbSet);

            expect(empty.chunks.length).toBe(20);
            expect(empty.chunks.every((c) => c.length === 0)).toBe(true);
            // 记录越界参数
            expect(() => decodeVgs1PageRecord(new Uint8Array(4), 0, 4, cbSet)).toThrow(/记录越界|码本索引|记录截断/);
            expect(() => decodeVgs1PageRecord(new Uint8Array(4), -1, 2, cbSet)).toThrow(/记录越界/);
            expect(() => decodeVgs1PageRecord(new Uint8Array(4), 0, -1, cbSet)).toThrow(/记录越界/);
            expect(() => decodeVgs1PageRecord(new Uint8Array(4), 2, 4, cbSet)).toThrow(/记录越界/);
            // 码本索引越界
            const badCb = Uint8Array.from([5, 0]);

            expect(() => decodeVgs1PageRecord(badCb, 0, badCb.length, cbSet)).toThrow(/码本索引/);
            // rawBits 长度不匹配
            {
                const lens = new Array(20).fill(0);

                lens[19] = 1;
                const rec = buildRecord(lens, 0, 0);
                expect(() => decodeVgs1PageRecord(rec, 0, rec.length, cbSet)).toThrow(/rawBits 长度不匹配/);
            }
            // uvarint 过长（lens[0] 连续 5 个 0x80）
            {
                const rec = Uint8Array.from([0, 0x80, 0x80, 0x80, 0x80, 0x80]);
                expect(() => decodeVgs1PageRecord(rec, 0, rec.length, cbSet)).toThrow(/uvarint 过长/);
            }
            // 页流总长异常
            {
                const lens = new Array(20).fill(0);

                lens[0] = 70000;
                const rec = buildRecord(lens, 0, 0);
                expect(() => decodeVgs1PageRecord(rec, 0, rec.length, cbSet)).toThrow(/页流总长异常/);
            }
            // rANS4 空符号流但载荷长度非 0
            {
                const rec = buildRecord([], 1, 0);

                expect(() => decodeVgs1PageRecord(rec, 0, rec.length, cbSet)).toThrow(/rANS4 空符号流但载荷长度非 0/);
            }
            // rANS1 空符号流但载荷长度非 0
            {
                const rec = buildRecord([], 0, 1);

                expect(() => decodeVgs1PageRecord(rec, 0, rec.length, cbSet)).toThrow(/rANS1 空符号流但载荷长度非 0/);
            }
            // rANS4 载荷越界
            {
                const lens = new Array(20).fill(0);

                lens[0] = 1;
                const rec = buildRecord(lens, 999999, 0);

                expect(() => decodeVgs1PageRecord(rec, 0, rec.length, cbSet)).toThrow(/rANS4 载荷越界/);
            }
            // rANS1 载荷越界
            {
                const lens = new Array(20).fill(0);

                lens[1] = 1;
                const rec = buildRecord(lens, 0, 999999);

                expect(() => decodeVgs1PageRecord(rec, 0, rec.length, cbSet)).toThrow(/rANS1 载荷越界/);
            }
            // 码本缺少某流 LUT
            {
                const noStream2 = parseVgs1Codebooks(buildMinimalCodebook({ missingStream: 2 }), 1);
                const lens = new Array(20).fill(0);

                lens[2] = 1;
                const rec = buildRecord(lens, 0, 0, new Array(16).fill(0));

                expect(() => decodeVgs1PageRecord(rec, 0, rec.length, noStream2)).toThrow(/码本缺少流 2/);
            }
            // 单符号流合法解码（4 lane 状态均等于 L 不触发规范化）
            {
                const lens = new Array(20).fill(0);

                lens[2] = 1;
                const state = (v: number) =>
                {
                    const b = new Uint8Array(4);

                    b[0] = v & 0xff;
                    b[1] = (v >>> 8) & 0xff;
                    b[2] = (v >>> 16) & 0xff;
                    b[3] = (v >>> 24) & 0xff;

                    return Array.from(b);
                };
                const tail = [...state(VGS1_RANS4_L), ...state(VGS1_RANS4_L), ...state(VGS1_RANS4_L), ...state(VGS1_RANS4_L)];
                const rec = buildRecord(lens, 0, 0, tail);
                const out = decodeVgs1PageRecord(rec, 0, rec.length, cbSet);

                expect(out.chunks[2].length).toBe(1);
                expect(out.chunks[2][0]).toBe(0);
                // x1 终态不是 L → 终态不匹配
                const badTail = [...tail];

                badTail[4] = (VGS1_RANS4_L + 1) & 0xff;
                badTail[5] = ((VGS1_RANS4_L + 1) >>> 8) & 0xff;
                badTail[6] = ((VGS1_RANS4_L + 1) >>> 16) & 0xff;
                badTail[7] = ((VGS1_RANS4_L + 1) >>> 24) & 0xff;
                const badRec = buildRecord(lens, 0, 0, badTail);

                expect(() => decodeVgs1PageRecord(badRec, 0, badRec.length, cbSet)).toThrow(/终态不匹配/);
            }
            // rANS1 单符号解码 + 终态/截断（构造 r1 单符号码本）
            {
                // 18 条 r4 流（chunk 0、2..18）全 tag=0（无 r4 流）
                const noR4: number[] = [];

                for (let k = 0; k < VGS1_R4_CHUNKS.length; k++) noR4.push(0);
                for (let ctx = 0; ctx < 6; ctx++)
                {
                    noR4.push(0x01); // 仅符号 0 出现
                    noR4.push(0xff); // freq 存储 255 → f=256
                }
                const r1Set = parseVgs1Codebooks(Uint8Array.from(noR4), 1);
                const lens = new Array(20).fill(0);

                lens[1] = 2;
                const stateBytes = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
                const tail = stateBytes(VGS1_RANS1_L);
                const rec = buildRecord(lens, 0, 0, tail);
                const out = decodeVgs1PageRecord(rec, 0, rec.length, r1Set);

                expect(Array.from(out.chunks[1])).toEqual([0, 0]);
                // 单符号解码后状态会更新（freq 256 → x = 256*(L>>>8)+0 = L）；x 终态正确
                const badTail = stateBytes(VGS1_RANS1_L + 1);
                const badRec = buildRecord(lens, 0, 0, badTail);

                expect(() => decodeVgs1PageRecord(badRec, 0, badRec.length, r1Set)).toThrow(/rANS1 终态不匹配/);
                const lens1 = new Array(20).fill(0);

                lens1[1] = 1;
                const shortRec = buildRecord(lens1, 0, 0, stateBytes(1));

                expect(() => decodeVgs1PageRecord(shortRec, 0, shortRec.length, r1Set)).toThrow(/rANS1 载荷截断|rANS1 终态/);
                expect(VGS1_RANS4_M).toBe(2048);
                expect(VGS1_RANS1_L).toBe(1048576);
            }
        });
    });

    describe('离线工具 CLI（pack-vgc1 / verify-vgc）', () =>
    {
        it('verify-vgc.mjs：用法/缺失/合法/--decode --vgm/损坏', () =>
        {
            const dir = makeTempDir();
            const vgcPath = join(dir, 'small_16.vgc');

            writeFileSync(vgcPath, smallVgc);
            // 用法 / 缺失文件
            const usage = runNodeCli('verify-vgc.mjs', []);

            expect(usage.status).toBe(2);
            expect(usage.stderr).toContain('Usage');
            const missing = runNodeCli('verify-vgc.mjs', [join(dir, 'nope.vgc')]);

            expect(missing.status).toBe(2);
            expect(missing.stderr).toContain('not found');
            // 合法
            const ok = runNodeCli('verify-vgc.mjs', [vgcPath]);

            expect(ok.status).toBe(0);
            expect(ok.stdout).toContain('RESULT=OK');
            expect(ok.stdout).toContain(`pages=${smallVgcParsed.header.totalPages}`);
            expect(ok.stdout).toContain(`slices=${smallVgcParsed.header.sliceCount}`);
            // --decode 与 --vgm 全页 bit-exact
            const decodeOnly = runNodeCli('verify-vgc.mjs', [vgcPath, '--decode']);

            expect(decodeOnly.status).toBe(0);
            expect(decodeOnly.stdout).toContain('non-root pages bit-exact');
            const bitExact = runNodeCli('verify-vgc.mjs', [vgcPath, '--decode', '--vgm', small16Path]);

            expect(bitExact.status).toBe(0);
            expect(bitExact.stdout).toContain('RESULT=OK');
            expect(bitExact.stdout).toContain('decode:');
            // 源 .vgm 不匹配 → 解码校验失败
            const wrongVgm = runNodeCli('verify-vgc.mjs', [vgcPath, '--decode', '--vgm', cubePath]);

            expect(wrongVgm.status).toBe(1);
            expect(wrongVgm.stderr).toContain('ERROR');
            expect(wrongVgm.stdout).toContain('RESULT=FAIL');
            // 结构损坏（截断）
            const brokenPath = join(dir, 'broken.vgc');

            writeFileSync(brokenPath, smallVgc.subarray(0, smallVgc.length - 32));
            const broken = runNodeCli('verify-vgc.mjs', [brokenPath]);

            expect(broken.status).toBe(1);
            expect(broken.stdout).toContain('RESULT=FAIL');
            expect(broken.stderr).toContain('ERROR');
            // 载荷损坏（结构索引仍合法，--decode 时逐页 CRC 拒绝）
            const payloadBrokenPath = join(dir, 'payload-broken.vgc');
            const payloadBroken = Buffer.from(smallVgc);

            payloadBroken[smallVgcParsed.sliceEntries[0].byteOffset + 32 + 4] ^= 0x5a;
            writeFileSync(payloadBrokenPath, payloadBroken);
            const decodeBroken = runNodeCli('verify-vgc.mjs', [payloadBrokenPath, '--decode']);

            expect(decodeBroken.status).toBe(1);
            expect(decodeBroken.stdout).toContain('RESULT=FAIL');
        });

        it('pack-vgc1.mjs：参数/缺失输入/非法输入/打包 + --verify/--manifest/--stats', () =>
        {
            const dir = makeTempDir();
            // 用法 / 缺失值 / 位置参数 / 缺失输入 / 非法参数
            const noArgs = runNodeCli('pack-vgc1.mjs', []);

            expect(noArgs.status).toBe(2);
            expect(noArgs.stderr).toContain('Usage');
            expect(runNodeCli('pack-vgc1.mjs', ['--vgm']).status).toBe(1);
            expect(runNodeCli('pack-vgc1.mjs', ['positional']).status).toBe(1);
            const missing = runNodeCli('pack-vgc1.mjs', ['--vgm', join(dir, 'nope.vgm'), '--out', join(dir, 'x.vgc')]);

            expect(missing.status).toBe(1);
            expect(missing.stderr).toContain('not found');
            const badPps = runNodeCli('pack-vgc1.mjs', ['--vgm', cubePath, '--out', join(dir, 'x.vgc'), '--pages-per-slice', '0']);

            expect(badPps.status).toBe(1);
            expect(badPps.stderr).toContain('pagesPerSlice');
            const notVgm = join(dir, 'not.vgm');

            writeFileSync(notVgm, Buffer.from('not a vgm file'));
            expect(runNodeCli('pack-vgc1.mjs', ['--vgm', notVgm, '--out', join(dir, 'x.vgc')]).status).toBe(1);
            // 合法打包（cube）+ 清单/统计/验证
            const outPath = join(dir, 'nested', 'cube.vgc');
            const manifestPath = join(dir, 'meta', 'cube.manifest.json');
            const statsPath = join(dir, 'meta', 'cube.stats.json');
            const ok = runNodeCli('pack-vgc1.mjs', [
                '--vgm', cubePath, '--out', outPath, '--id', 'cube-demo',
                '--pages-per-slice', '4', '--verify', '--manifest', manifestPath, '--stats', statsPath,
            ]);

            expect(ok.status).toBe(0);
            expect(ok.stdout).toContain('vgc1 structure: RESULT=OK');
            expect(ok.stdout).toContain('verify: bit-exact');
            expect(ok.stdout).toContain('cube-demo');
            const written = readFileSync(outPath);
            const verifyWritten = verifyVgc1Structure(written);

            expect(verifyWritten.ok).toBe(true);
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

            expect(manifest.format).toBe('f3d-vgc1-manifest/1');
            expect(manifest.asset).toBe('cube-demo');
            expect(manifest.source.file).toBe('cube.vgm');
            expect(manifest.output.file).toBe('cube.vgc');
            expect(manifest.output.bytes).toBe(written.length);
            expect(manifest.verify.bitExact).toBe(true);
            const stats = JSON.parse(readFileSync(statsPath, 'utf8'));

            expect(stats.timingsMs).toBeTruthy();
            expect(stats.env.node).toMatch(/^v\d+/);
            expect(typeof stats.env.cpuCount).toBe('number');
            // 多页 small_16 默认 4 页/切片
            const smallOut = join(dir, 'small_16.vgc');
            const smallResult = runNodeCli('pack-vgc1.mjs', ['--vgm', small16Path, '--out', smallOut, '--verify']);

            expect(smallResult.status).toBe(0);
            expect(verifyVgc1Structure(readFileSync(smallOut)).ok).toBe(true);
            expect(runNodeCli('verify-vgc.mjs', [smallOut, '--decode', '--vgm', small16Path]).status).toBe(0);
        });
    });
});

/** 读取 cube `.vgm` 中 RAW 元数据表的相对偏移（来自原始 `.vgm` 头）。 */
function smallVgmOffset(which: 'cubePageTable' | 'cubeGroupDir'): number
{
    const cubeBytes = readFileSync(cubePath);
    const parsed = parseVgm(toArrayBuffer(cubeBytes));

    if (which === 'cubePageTable') return parsed.header.pageTableOffset;

    return parsed.header.groupDirOffset;
}
