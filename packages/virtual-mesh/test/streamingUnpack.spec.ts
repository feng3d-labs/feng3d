import { describe, expect, it } from 'vitest';
import { parseVgc } from '../src/format/vgc-format';
import { decodeAllVgcPages } from '../src/format/vgc-decode';
import { buildGeometryBuffers } from '../src/GPU/page-pool';
import { computePageUnpackLayout, unpackPagePayload } from '../src/GPU/page-unpack';
import { citadel128VgmPath, encodeVgcFromFile, small16VgmPath } from './helpers/streamingFixtures';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

function bytesEqual(a: ArrayBufferView, b: ArrayBufferView): boolean
{
    const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

    if (ua.byteLength !== ub.byteLength) return false;
    for (let i = 0; i < ua.byteLength; i++) if (ua[i] !== ub[i]) return false;

    return true;
}

describe('@feng3d/virtual-mesh #1059 单页解包（page-unpack）与整包 buildGeometryBuffers bit-exact', () =>
{
    it('small_16 与 citadel_128：逐页解包拼装与整包解包逐字节一致（顶点/法线/索引/簇 geom）', () =>
    {
        for (const sourcePath of [small16VgmPath, citadel128VgmPath])
        {
            const { buffer } = encodeVgcFromFile(sourcePath, 4);
            const vgc = parseVgc(toArrayBuffer(buffer));
            const parsed = vgc.parsed;
            const decoded = decodeAllVgcPages(vgc, toArrayBuffer(buffer));
            const full = buildGeometryBuffers(parsed, decoded.payloads);
            const ct = parsed.clusters;
            const N = ct.count;
            const P = parsed.pages.length;
            const vertBaseOf = new Uint32Array(N);
            const indexBaseWordOf = new Uint32Array(N);
            let vCursor = 0;
            let iCursor = 0;

            for (let c = 0; c < N; c++)
            {
                vertBaseOf[c] = vCursor;
                indexBaseWordOf[c] = iCursor;
                vCursor += ct.vertCount[c];
                iCursor += Math.ceil((ct.triCount[c] * 3) / 2);
            }
            expect(vCursor).toBe(full.stats.totalVertices);
            expect(iCursor).toBe(full.stats.totalIndexWords);
            let totalPageVerts = 0;
            let totalPageIndexWords = 0;
            let totalMismatch = 0;
            let maxVerts = 0;
            let maxIndexWords = 0;

            for (let p = 0; p < P; p++)
            {
                const page = parsed.pages[p];
                const layout = computePageUnpackLayout(parsed, p);
                const unpacked = unpackPagePayload(parsed, p, decoded.payloads[p]);

                expect(unpacked.mismatchCount).toBe(0);
                expect(layout.clusterCount).toBe(page.clusterCount);
                expect(layout.clusterStart).toBe(page.clusterStart);
                expect(unpacked.vertexPos.length).toBe(layout.vertexCount * 4);
                expect(unpacked.vertexNormal.length).toBe(layout.vertexCount);
                expect(unpacked.indices.length).toBe(layout.indexWordCount);
                // 页内簇局部基址单调递增且与整包基址差为页前缀
                const pageVertBase = vertBaseOf[page.clusterStart];
                const pageIndexBase = indexBaseWordOf[page.clusterStart];

                for (let i = 0; i < layout.clusterCount; i++)
                {
                    const c = page.clusterStart + i;

                    expect(pageVertBase + layout.clusterLocalVertBase[i]).toBe(vertBaseOf[c]);
                    expect(pageIndexBase + layout.clusterLocalIndexBase[i]).toBe(indexBaseWordOf[c]);
                }
                if (layout.vertexCount > 0)
                {
                    const slicePos = full.vertexPos.subarray(pageVertBase * 4, (pageVertBase + layout.vertexCount) * 4);
                    const sliceNormal = full.vertexNormal.subarray(pageVertBase, pageVertBase + layout.vertexCount);

                    expect(bytesEqual(unpacked.vertexPos, slicePos)).toBe(true);
                    expect(bytesEqual(unpacked.vertexNormal, sliceNormal)).toBe(true);
                }
                if (layout.indexWordCount > 0)
                {
                    const sliceIndices = full.indices.subarray(pageIndexBase, pageIndexBase + layout.indexWordCount);

                    expect(bytesEqual(unpacked.indices, sliceIndices)).toBe(true);
                }
                totalPageVerts += layout.vertexCount;
                totalPageIndexWords += layout.indexWordCount;
                totalMismatch += unpacked.mismatchCount;
                if (layout.vertexCount > maxVerts) maxVerts = layout.vertexCount;
                if (layout.indexWordCount > maxIndexWords) maxIndexWords = layout.indexWordCount;
            }
            expect(totalMismatch).toBe(0);
            expect(totalPageVerts).toBe(full.stats.totalVertices);
            expect(totalPageIndexWords).toBe(full.stats.totalIndexWords);
            expect(maxVerts).toBeGreaterThan(0);
            expect(maxIndexWords).toBeGreaterThan(0);
            // 页槽尺寸估算与整包解包字节口径合理：slotBytes >= 最大页解包 + maxPageBytes
            expect(maxVerts * 20 + maxIndexWords * 4).toBeLessThanOrEqual(full.stats.totalVertices * 20 + full.stats.totalIndexWords * 4);
        }
    });

    it('健壮性：损坏/截断页载荷不崩溃（mismatch>0），非法页号明确抛错', () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const parsed = vgc.parsed;
        const decoded = decodeAllVgcPages(vgc, toArrayBuffer(buffer));

        expect(() => computePageUnpackLayout(parsed, -1)).toThrow(/越界/);
        expect(() => computePageUnpackLayout(parsed, parsed.pages.length)).toThrow(/越界/);
        expect(() => unpackPagePayload(parsed, 99, decoded.payloads[0])).toThrow(/越界/);
        expect(() => unpackPagePayload(parsed, 0, null as unknown as Uint8Array)).toThrow(/非 Uint8Array/);

        const short = decoded.payloads[0].slice(0, 8);
        const unpacked = unpackPagePayload(parsed, 0, short);

        expect(unpacked.mismatchCount).toBeGreaterThan(0);
        expect(unpacked.vertexPos.every((v) => Number.isFinite(v))).toBe(true);
        expect(unpacked.vertexNormal.length).toBe(computePageUnpackLayout(parsed, 0).vertexCount);
        // 全零载荷：仍返回预期尺寸、不抛错
        const zeros = unpackPagePayload(parsed, 0, new Uint8Array(decoded.payloads[0].byteLength));

        expect(zeros.vertexPos.length).toBe(computePageUnpackLayout(parsed, 0).vertexCount * 4);
        expect(zeros.mismatchCount).toBe(0);
        // computePageUnpackLayout 与 unpackPagePayload 布局一致
        const layout = computePageUnpackLayout(parsed, 1);

        expect(layout).toEqual({
            pageId: 1,
            clusterStart: parsed.pages[1].clusterStart,
            clusterCount: parsed.pages[1].clusterCount,
            vertexCount: layout.vertexCount,
            indexWordCount: layout.indexWordCount,
            clusterLocalVertBase: layout.clusterLocalVertBase,
            clusterLocalIndexBase: layout.clusterLocalIndexBase,
        });
    });
});
