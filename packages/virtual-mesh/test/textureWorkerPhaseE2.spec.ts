import { describe, expect, it } from 'vitest';
import {
    buildVtc1MipCache,
    parseVtc1MipCache,
    VTC1_MIP_CACHE_HEADER_BYTES,
    VTC1_MIP_CACHE_MAGIC,
} from '../src/format/vtc1-mip-cache';
import { generateVtc1MipChain } from '../src/format/vtc1-mip';
import { decodeVtc1 } from '../src/format/vtc1';
import {
    createTextureWorkerPool,
    disposeSharedTextureWorkerPool,
    type TextureWorkerPort,
} from '../src/GPU/texture-worker-pool';
import {
    startTextureWorker,
    type TextureWorkerScope,
} from '../src/GPU/texture-worker-runtime';
import { createVtc1GpuTextureData } from '../src/GPU/texture-upload';
import {
    createPbrMaterialFromVtc1Bytes,
    createPixelsTextureData,
    loadPbrMaterialFromUrls,
    prepareVtc1Texture,
} from '../src/logic/VirtualMeshTextureLoader';
import { encodeVtc1 as offEncodeVtc1 } from '../../../tools/vgm-offline/vtc1.mjs';
import { buildVtc1MipCacheOffline } from '../../../tools/vgm-offline/vtc1-mip-cache.mjs';

function makeImage(width: number, height: number, seed = 17): Uint8Array
{
    const rgba = new Uint8Array(width * height * 4);

    for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37 + seed) & 0xff;
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

    return rgba;
}

function makeVtc1(width: number, height: number, encoding: number, semantic: number, colorSpace: number, seed = 17): Uint8Array
{
    const rgba = makeImage(width, height, seed);
    const enc = offEncodeVtc1(rgba, width, height, { encoding, semantic, colorSpace });

    return new Uint8Array(enc.buffer);
}

function res(status: number, bytes: Uint8Array): Response
{
    return {
        ok: status >= 200 && status < 300,
        status,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    } as unknown as Response;
}

interface FakeWorker
{
    readonly port: TextureWorkerPort;
    readonly terminated: () => number;
}

/** 进程内 Worker 替身：postMessage → 同线程微任务调用 startTextureWorker 运行时 → 回送 onmessage。 */
function createFakeWorker(options: { readonly failOnPost?: boolean } = {}): FakeWorker
{
    let terminated = 0;
    let scope: TextureWorkerScope | null = null;
    const port: TextureWorkerPort = {
        onmessage: null,
        onerror: null,
        postMessage(message: unknown)
        {
            if (options.failOnPost)
            {
                queueMicrotask(() => port.onerror?.({ message: 'fake worker post failure' }));

                return;
            }
            queueMicrotask(() =>
            {
                scope?.onmessage?.({ data: message as never });
            });
        },
        terminate()
        {
            terminated++;
        },
    };
    scope = {
        onmessage: null,
        postMessage(message, _transfer)
        {
            queueMicrotask(() => port.onmessage?.({ data: message }));
        },
    };
    startTextureWorker(scope);

    return { port, terminated: () => terminated };
}

function shaCompareLevels(a: Uint8Array[], b: Uint8Array[]): void
{
    expect(a.length).toBe(b.length);
    for (let i = 0; i < a.length; i++)
    {
        expect(Buffer.compare(Buffer.from(a[i]), Buffer.from(b[i]))).toBe(0);
    }
}

describe('核心冲刺 E2：VTC1 mip Worker / 离线 VTCM 缓存', () =>
{
    it('VTCM 离线工具与运行时 build 逐字节一致；parse 还原完整链与 generateVtc1MipChain 一致；损坏/不匹配拒绝', () =>
    {
        const cases: Array<[number, number, number, number, number]> = [
            [17, 9, 1, 0, 0],
            [16, 16, 2, 1, 1],
            [13, 7, 3, 2, 1],
        ];

        for (const [w, h, encoding, semantic, colorSpace] of cases)
        {
            const source = makeVtc1(w, h, encoding, semantic, colorSpace);
            const runtimeCache = buildVtc1MipCache(source);
            const offline = buildVtc1MipCacheOffline(source).bytes;

            expect(Buffer.compare(Buffer.from(runtimeCache), Buffer.from(offline))).toBe(0);
            const parsed = parseVtc1MipCache(runtimeCache, source);
            const ref = generateVtc1MipChain(source);

            expect(parsed.mipLevelCount).toBe(ref.mipLevelCount);
            expect(parsed.levels.length).toBe(ref.mipLevelCount);
            shaCompareLevels(parsed.levels.map((l) => l.payload), ref.levels.map((l) => l.payload));
            expect(parsed.cacheInfo.sourceBytes).toBe(source.byteLength);
            expect(parsed.cacheInfo.cacheBytes).toBe(runtimeCache.byteLength);
            expect(parsed.cacheInfo.payloadBytes).toBe(runtimeCache.byteLength - VTC1_MIP_CACHE_HEADER_BYTES);

            // 损坏：magic / version / 尾随 / 源不匹配 / 载荷翻转
            const badMagic = runtimeCache.slice();

            badMagic[0] ^= 0xff;
            expect(() => parseVtc1MipCache(badMagic, source)).toThrow(/VTCM/);
            const badVersion = runtimeCache.slice();

            badVersion[4] = 9;
            expect(() => parseVtc1MipCache(badVersion, source)).toThrow(/VTCM/);
            expect(() => parseVtc1MipCache(runtimeCache, makeVtc1(w, h, encoding, semantic, colorSpace, 99))).toThrow(/VTCM/);
            expect(() => parseVtc1MipCache(new Uint8Array(runtimeCache.byteLength - 1), source)).toThrow(/VTCM/);
            const trailing = new Uint8Array(runtimeCache.byteLength + 1);

            trailing.set(runtimeCache);
            expect(() => parseVtc1MipCache(trailing, source)).toThrow(/VTCM/);
            const flipped = runtimeCache.slice();

            flipped[VTC1_MIP_CACHE_HEADER_BYTES + 1] ^= 0xff;
            expect(() => parseVtc1MipCache(flipped, source)).toThrow(/VTCM/);
            expect(() => parseVtc1MipCache(new Uint8Array([1, 2, 3]), source)).toThrow(/VTCM/);
            expect(VTC1_MIP_CACHE_MAGIC).toBe(0x4d435456);
        }
    });

    it('贴图 Worker 池：mipChain 与主线程逐字节一致、worker/main 统计；Worker 异常自动回退主线程', async () =>
    {
        const source = makeVtc1(32, 32, 1, 0, 0);
        const ref = generateVtc1MipChain(source, { maxMipLevels: 6 });
        const fake = createFakeWorker();
        const pool = createTextureWorkerPool({ workerCount: 2, createWorker: () => fake.port });

        const workerResult = await pool.mipChain(source, { maxMipLevels: 6 });

        expect(workerResult.source).toBe('worker');
        expect(workerResult.workerIndex).toBeGreaterThanOrEqual(0);
        expect(workerResult.chain.mipLevelCount).toBe(6);
        expect(workerResult.workerMs).toBeGreaterThanOrEqual(0);
        shaCompareLevels(workerResult.chain.levels.map((l) => l.payload), ref.levels.map((l) => l.payload));
        const stats = pool.stats();

        expect(stats.mode).toBe('worker');
        expect(stats.workerMipJobs).toBe(1);
        expect(stats.workerJobs).toBe(1);
        expect(stats.mainMipJobs).toBe(0);
        expect(stats.mainThreadMipMs).toBe(0);
        pool.dispose();
        expect(fake.terminated()).toBe(2);

        const mainPool = createTextureWorkerPool({ workerCount: 0 });
        const mainResult = await mainPool.mipChain(source, { maxMipLevels: 6 });

        expect(mainResult.source).toBe('main');
        shaCompareLevels(mainResult.chain.levels.map((l) => l.payload), ref.levels.map((l) => l.payload));
        expect(mainPool.stats().mainMipJobs).toBe(1);
        expect(mainPool.stats().mode).toBe('main');
        expect(mainPool.stats().fallbackReason).toContain('workerCount=0');
        mainPool.dispose();

        // Worker 抛 onerror → 当前任务主线程回退 + 池切换到 main
        const failing = createFakeWorker({ failOnPost: true });
        const failingPool = createTextureWorkerPool({ workerCount: 1, createWorker: () => failing.port });
        const fallback = await failingPool.mipChain(source, { maxMipLevels: 6 });

        expect(fallback.source).toBe('main');
        shaCompareLevels(fallback.chain.levels.map((l) => l.payload), ref.levels.map((l) => l.payload));
        expect(failingPool.stats().workerErrors).toBeGreaterThan(0);
        expect(failingPool.stats().mode).toBe('main');
        expect(failingPool.stats().mainMipJobs).toBe(1);
        failingPool.dispose();

        // 1 层（maxMipLevels=1）只返回 base
        const baseOnly = await createTextureWorkerPool({ workerCount: 0 }).mipChain(source, { maxMipLevels: 1 });

        expect(baseOnly.chain.mipLevelCount).toBe(1);
        expect(baseOnly.chain.levels.length).toBe(1);
        await expect(pool.mipChain(new Uint8Array([1, 2, 3]))).rejects.toThrow();
        disposeSharedTextureWorkerPool();
    });

    it('decodeVtc1 / decodeImage Worker 协议：返回 RGBA8（Transferable）与统计；无 createImageBitmap 时报错回退', async () =>
    {
        const source = makeVtc1(16, 16, 2, 1, 1);
        const fake = createFakeWorker();
        const pool = createTextureWorkerPool({ workerCount: 2, createWorker: () => fake.port });
        const decoded = await pool.decodeVtc1(source);

        expect(decoded.source).toBe('worker');
        expect(decoded.decoded.width).toBe(16);
        expect(decoded.decoded.height).toBe(16);
        expect(decoded.decoded.rgba.byteLength).toBe(16 * 16 * 4);
        expect(pool.stats().workerDecodeJobs).toBe(1);
        await expect(pool.decodeVtc1(new Uint8Array([1, 2, 3]))).rejects.toThrow();

        // 注入最小 createImageBitmap/OffscreenCanvas 替身验证 decode-image Worker 协议
        const g = globalThis as unknown as {
            createImageBitmap?: unknown;
            OffscreenCanvas?: unknown;
        };
        const prevBitmap = g.createImageBitmap;
        const prevCanvas = g.OffscreenCanvas;

        g.createImageBitmap = async () => ({ width: 2, height: 2, close() { /* noop */ } });
        g.OffscreenCanvas = class
        {
            constructor(public width: number, public height: number) { /* noop */ }
            getContext()
            {
                const w = this.width;
                const h = this.height;

                return {
                    drawImage() { /* noop */ },
                    getImageData()
                    {
                        return { data: new Uint8ClampedArray(w * h * 4).fill(77) };
                    },
                };
            }
        };
        try
        {
            const img = await pool.decodeImage(new Uint8Array([9, 9, 9]), 'image/avif', 'srgb');

            expect(img.source).toBe('worker');
            expect(img.pixels.width).toBe(2);
            expect(img.pixels.height).toBe(2);
            expect(img.pixels.colorSpace).toBe('srgb');
            expect(img.pixels.rgba[0]).toBe(77);
            expect(pool.stats().workerImageDecodeJobs).toBe(1);
        }
        finally
        {
            g.createImageBitmap = prevBitmap;
            g.OffscreenCanvas = prevCanvas;
        }
        pool.dispose();
    });

    it('loadPbrMaterialFromUrls：4 通道 BC 直传 Worker mip / pregen 缓存命中与未命中回退 / sync / 无 BC Worker 解码', async () =>
    {
        const bc1 = makeVtc1(16, 16, 1, 0, 0, 11);
        const bc5 = makeVtc1(16, 16, 2, 1, 1, 22);
        const bc4x3 = makeVtc1(16, 16, 3, 2, 1, 33);
        const fake = createFakeWorker();
        const pool = createTextureWorkerPool({ workerCount: 4, createWorker: () => fake.port });
        const mipBytes: Record<string, Uint8Array> = {
            baseColor: buildVtc1MipCache(bc1),
            normal: buildVtc1MipCache(bc5),
            orm: buildVtc1MipCache(bc4x3),
            emissive: buildVtc1MipCache(bc1),
        };
        const vtcBytes: Record<string, Uint8Array> = { baseColor: bc1, normal: bc5, orm: bc4x3, emissive: bc1 };
        const makeFetch = (serveCache: boolean): typeof fetch => (async (url: string | URL | Request) =>
        {
            const u = String(url);

            for (const channel of Object.keys(vtcBytes))
            {
                if (u.endsWith(`/${channel}.vtc1`)) return res(200, vtcBytes[channel]);
                if (serveCache && u.endsWith(`/${channel}.vtc1.mip`)) return res(200, mipBytes[channel]);
            }

            return res(404, new Uint8Array(0));
        }) as unknown as typeof fetch;

        // 1) Worker 模式（auto）：4 通道 BC 直传、mip 来自 Worker、主线程阻塞 0
        const workerLoaded = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'vtc1',
            fetchImpl: makeFetch(false),
            decodeImage: async () => { throw new Error('不应走图像解码'); },
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: 'worker',
            mipWorkerPool: pool,
        });

        expect(workerLoaded.stats.gpuDirectChannels).toBe(4);
        expect(workerLoaded.stats.mip.mode).toBe('worker');
        expect(workerLoaded.stats.mip.workerJobs).toBe(4);
        expect(workerLoaded.stats.mip.syncFallbacks).toBe(0);
        expect(workerLoaded.stats.mip.mainThreadBlockMs).toBe(0);
        expect(workerLoaded.stats.mip.workerMs).toBeGreaterThanOrEqual(0);
        expect(workerLoaded.stats.channels.every((c) => c.gpu?.mipSource === 'worker')).toBe(true);
        // 与同步 mip 结果逐字节一致（level ≥ 1）
        const syncBc1 = createVtc1GpuTextureData(bc1, 'sync', { preferCompressedGpuFormat: true, hasBcFeature: true, generateMipmaps: true });
        const workerSources = workerLoaded.material.textures.baseColor.sources!;
        const syncSources = syncBc1.main.sources!;

        expect(workerSources.length).toBe(syncSources.length);
        for (let i = 1; i < workerSources.length; i++)
        {
            const a = (workerSources[i] as unknown as { data: Uint8Array; mipLevel: number });
            const b = (syncSources[i] as unknown as { data: Uint8Array; mipLevel: number });

            expect(a.mipLevel).toBe(i);
            expect(Buffer.compare(Buffer.from(a.data), Buffer.from(b.data))).toBe(0);
        }
        expect(workerLoaded.material.ormSplit?.g.descriptor.format).toBe('bc4-r-unorm');
        // 全部通道（BC1/BC5/BC4x3）level ≥ 1 均与同步一致
        for (const [channel, srcBytes] of Object.entries({ baseColor: bc1, normal: bc5, orm: bc4x3, emissive: bc1 }))
        {
            const syncData = createVtc1GpuTextureData(srcBytes, `sync_${channel}`, { preferCompressedGpuFormat: true, hasBcFeature: true, generateMipmaps: true });
            const workerTexture = (workerLoaded.material.textures as unknown as Record<string, { sources?: unknown[] }>)[channel];

            if (channel === 'orm')
            {
                const gSources = workerLoaded.material.ormSplit!.g.sources!;

                for (let i = 1; i < syncData.textures[1].sources!.length; i++)
                {
                    const a = gSources[i] as unknown as { data: Uint8Array };
                    const b = syncData.textures[1].sources![i] as unknown as { data: Uint8Array };

                    expect(Buffer.compare(Buffer.from(a.data), Buffer.from(b.data))).toBe(0);
                }
                const bSources = workerLoaded.material.ormSplit!.b.sources!;

                for (let i = 1; i < syncData.textures[2].sources!.length; i++)
                {
                    const a = bSources[i] as unknown as { data: Uint8Array };
                    const b = syncData.textures[2].sources![i] as unknown as { data: Uint8Array };

                    expect(Buffer.compare(Buffer.from(a.data), Buffer.from(b.data))).toBe(0);
                }
            }
            else
            {
                const workerSources = workerTexture.sources!;
                const syncSources = syncData.main.sources!;

                expect(workerSources.length).toBe(syncSources.length);
                for (let i = 1; i < workerSources.length; i++)
                {
                    const a = workerSources[i] as unknown as { data: Uint8Array };
                    const b = syncSources[i] as unknown as { data: Uint8Array };

                    expect(Buffer.compare(Buffer.from(a.data), Buffer.from(b.data))).toBe(0);
                }
            }
        }

        // 2) pregen 模式命中离线 VTCM：不触发 Worker、主线程阻塞 0
        const pregenLoaded = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'vtc1',
            fetchImpl: makeFetch(true),
            decodeImage: async () => { throw new Error('不应走图像解码'); },
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: 'pregen',
            mipWorkerPool: pool,
        });

        expect(pregenLoaded.stats.mip.pregenHits).toBe(4);
        expect(pregenLoaded.stats.mip.workerJobs).toBe(0);
        expect(pregenLoaded.stats.mip.mainThreadBlockMs).toBe(0);
        expect(pregenLoaded.stats.mip.pregenBytes).toBe(Object.values(mipBytes).reduce((s, b) => s + b.byteLength, 0));
        expect(pregenLoaded.stats.channels.every((c) => c.gpu?.mipSource === 'pregen')).toBe(true);
        // 与 sync / worker 像素/数据一致
        expect(pregenLoaded.stats.gpuBytes).toBe(workerLoaded.stats.gpuBytes);

        // 3) pregen 未命中（404）→ 回退 Worker
        const pregenMiss = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'vtc1',
            fetchImpl: makeFetch(false),
            decodeImage: async () => { throw new Error('不应走图像解码'); },
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: 'pregen',
            mipWorkerPool: pool,
        });

        expect(pregenMiss.stats.mip.pregenHits).toBe(0);
        expect(pregenMiss.stats.mip.pregenMisses).toBe(4);
        expect(pregenMiss.stats.mip.workerJobs).toBe(4);
        expect(pregenMiss.stats.channels.every((c) => c.gpu?.mipSource === 'worker')).toBe(true);

        // 4) sync 模式强制同步（即使给了 Worker 池）
        const syncLoaded = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'vtc1',
            fetchImpl: makeFetch(false),
            decodeImage: async () => { throw new Error('不应走图像解码'); },
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: 'sync',
            mipWorkerPool: pool,
        });

        expect(syncLoaded.stats.mip.workerJobs).toBe(0);
        expect(syncLoaded.stats.mip.syncFallbacks).toBe(4);
        expect(syncLoaded.stats.mip.mainThreadBlockMs).toBeGreaterThan(0);
        expect(syncLoaded.stats.gpuBytes).toBe(workerLoaded.stats.gpuBytes);

        // 5) 无 BC 特性：RGBA8 回退 + VTC1 解码走 Worker
        const rgbaLoaded = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'vtc1',
            fetchImpl: makeFetch(false),
            decodeImage: async () => { throw new Error('不应走图像解码'); },
            hasBcFeature: false,
            decodeWorkerPool: pool,
        });

        expect(rgbaLoaded.stats.gpuDirectChannels).toBe(0);
        expect(rgbaLoaded.stats.channels.every((c) => c.gpu?.mipSource === 'engine')).toBe(true);
        expect(rgbaLoaded.stats.decode.workerJobs).toBe(4);
        expect(rgbaLoaded.stats.decode.mainThreadBlockMs).toBe(0);
        expect(rgbaLoaded.stats.channels.every((c) => c.mipInfo?.decodeSource === 'worker')).toBe(true);
        expect(rgbaLoaded.material.textures.baseColor.descriptor.format).toBe('rgba8unorm-srgb');

        // 6) Worker 池失败（onerror）时 prepare 自动回退同步
        const failingPool = createTextureWorkerPool({ workerCount: 1, createWorker: () => createFakeWorker({ failOnPost: true }).port });
        const failedFallback = await prepareVtc1Texture(bc1, {
            preferCompressedGpuFormat: true,
            hasBcFeature: true,
            mipMode: 'worker',
            mipWorkerPool: failingPool,
        });

        expect(failedFallback.mipInfo.mipSource).toBe('sync');
        expect(failedFallback.mipInfo.syncFallback).toBe(true);
        expect(failedFallback.gpu.directCompressed).toBe(true);
        expect(failedFallback.gpu.mipSource).toBe('sync');
        failingPool.dispose();
        pool.dispose();
    });

    it('createPbrMaterialFromVtc1Bytes：世界贴图全通道 BC 直传（ORM 拆分）与无 BC 回退；createPixelsTextureData reuseBuffer', async () =>
    {
        const bc1 = makeVtc1(16, 16, 1, 0, 0, 51);
        const bc5 = makeVtc1(16, 16, 2, 1, 1, 52);
        const bc4x3 = makeVtc1(16, 16, 3, 2, 1, 53);
        const textureBytes = new Map<string, Uint8Array>([
            ['tex_base', bc1],
            ['tex_normal', bc5],
            ['tex_orm', bc4x3],
            ['tex_emissive', bc1],
        ]);
        const materialDef = {
            id: 'mat',
            baseColorTexture: 'tex_base',
            normalTexture: 'tex_normal',
            ormTexture: 'tex_orm',
            emissiveTexture: 'tex_emissive',
            baseColorFactor: [1, 1, 1, 1] as const,
            metallicFactor: 1,
            roughnessFactor: 1,
            emissiveStrength: 0.8,
            doubleSided: false,
        };
        const fake = createFakeWorker();
        const pool = createTextureWorkerPool({ workerCount: 4, createWorker: () => fake.port });
        const built = await createPbrMaterialFromVtc1Bytes({
            material: materialDef,
            textureBytes,
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: 'worker',
            mipWorkerPool: pool,
            labelPrefix: 'PBRWorld',
        });

        expect(built.stats.gpuDirectChannels).toBe(4);
        expect(built.stats.mip.workerJobs).toBe(4);
        expect(built.stats.mip.mainThreadBlockMs).toBe(0);
        expect(built.material.textures.baseColor.descriptor.format).toBe('bc1-rgba-unorm-srgb');
        expect(built.material.textures.normal.descriptor.format).toBe('bc5-rg-unorm');
        expect(built.material.textures.orm.descriptor.format).toBe('bc4-r-unorm');
        expect(built.material.ormSplit?.g.descriptor.format).toBe('bc4-r-unorm');
        expect(built.material.ormSplit?.b.descriptor.format).toBe('bc4-r-unorm');
        expect(built.material.textures.baseColor.sources?.length).toBe(5);
        expect(built.stats.channels.every((c) => c.source === 'vtc1-bytes')).toBe(true);

        // 无 BC → RGBA8 回退（Worker 解码）
        const decoded = decodeVtc1(bc1);
        const decodedMap = new Map([['tex_base', decoded]]);
        const fallback = await createPbrMaterialFromVtc1Bytes({
            material: { ...materialDef, normalTexture: null, ormTexture: null, emissiveTexture: null },
            textureBytes: new Map(),
            decodedTextures: decodedMap,
            hasBcFeature: false,
            mipWorkerPool: null,
        });

        expect(fallback.stats.gpuDirectChannels).toBe(0);
        expect(fallback.material.textures.baseColor.descriptor.format).toBe('rgba8unorm-srgb');
        expect(fallback.material.textures.normal.descriptor.size).toEqual([1, 1, 1]);
        expect(fallback.stats.channels.find((c) => c.channel === 'baseColor')?.source).toBe('decoded');

        // reuseBuffer=true 不再复制像素缓冲（默认仍复制隔离）
        const rgba = new Uint8Array(16);

        rgba[0] = 9;
        const shared = createPixelsTextureData({ width: 2, height: 2, rgba, colorSpace: 'srgb' }, 'reuse', { reuseBuffer: true });
        const copied = createPixelsTextureData({ width: 2, height: 2, rgba, colorSpace: 'srgb' }, 'copy');

        expect((shared.sources![0] as unknown as { data: Uint8Array }).data).toBe(rgba);
        expect((copied.sources![0] as unknown as { data: Uint8Array }).data).not.toBe(rgba);
        pool.dispose();
    });
});
