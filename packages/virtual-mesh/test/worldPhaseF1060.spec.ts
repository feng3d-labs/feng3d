import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseVwp1, parseVwp1Prefix } from '../src/world/vwp1-format';
import { loadVirtualWorldAsset } from '../src/world/virtual-world-loader';
import { openVwp1StreamingWorld } from '../src/streaming/world-streaming';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import { createPbrMaterialFromVtc1Bytes } from '../src/logic/VirtualMeshTextureLoader';
import { buildVtc1MipCache } from '../src/format/vtc1-mip-cache';
import { buildVwp1, verifyVwp1Structure } from '../../../tools/vgm-offline/vwp1-codec.mjs';
import { buildVtc1MipCacheOffline } from '../../../tools/vgm-offline/vtc1-mip-cache.mjs';
import { encodeVtc1 } from '../../../tools/vgm-offline/vtc1.mjs';
import { encodeVgc1 } from '../../../tools/vgm-offline/vgc-codec.mjs';
import { inferAvifTextureDef, applyConvertedTexturesToSpec } from '../../../tools/vgm-offline/avif-set-to-vtc1.mjs';

const fixturesDir = fileURLToPath(new URL('../test/fixtures/', import.meta.url));
const resourcesDir = fileURLToPath(new URL('../../feng3d/examples/resources/virtual-mesh/', import.meta.url));

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

function makeImage(width: number, height: number, seed = 17): Uint8Array
{
    const rgba = new Uint8Array(width * height * 4);

    for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37 + seed) & 0xff;
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

    return rgba;
}

function makeVtc1(width: number, height: number, encoding: number, semantic: number, colorSpace: number, seed = 17): Uint8Array
{
    const enc = encodeVtc1(makeImage(width, height, seed), width, height, { encoding, semantic, colorSpace });

    return new Uint8Array(enc.buffer, enc.byteOffset, enc.byteLength);
}

function buildEmbeddedWorld(options: { duplicate?: boolean } = {}): {
    bytes: Buffer;
    mipCaches: Map<string, Uint8Array>;
    textureBytes: Map<string, Uint8Array>;
    stats: { breakdown: { mipCachesBytes: number }; textureOffsets: Record<string, { offset: number; mipCache?: { offset: number; length: number } }> };
}
{
    const cubeVgm = readFileSync(`${fixturesDir}cube.vgm`);
    const cube = encodeVgc1(cubeVgm, { pagesPerSlice: 4 }).buffer;
    const defs = [
        { id: 'pbr_baseColor', semantic: 0, encoding: 1, colorSpace: 0 },
        { id: 'pbr_normal', semantic: 1, encoding: 2, colorSpace: 1 },
    ];
    const textures = [];
    const mipCaches = new Map<string, Uint8Array>();
    const textureBytes = new Map<string, Uint8Array>();

    for (const def of defs)
    {
        const bytes = readFileSync(`${resourcesDir}world/${def.id}.vtc1`);
        const mipCache = buildVtc1MipCacheOffline(bytes).bytes;

        textures.push({ id: def.id, bytes, mipCache });
        mipCaches.set(def.id, mipCache);
        textureBytes.set(def.id, new Uint8Array(bytes));
        if (options.duplicate && def.id === 'pbr_baseColor')
        {
            // 同内容重复贴图：离线去重应共享 VTC1 blob 与 VTCM mipCache 偏移（N3）
            textures.push({ id: `${def.id}_dup`, bytes, mipCache });
            mipCaches.set(`${def.id}_dup`, mipCache);
            textureBytes.set(`${def.id}_dup`, new Uint8Array(bytes));
        }
    }
    const built = buildVwp1({
        worldId: 'test_vtcm_world',
        pagesPerSlice: 4,
        assets: [{ id: 'cube', bytes: cube }],
        textures,
        materials: [{ id: 'm', baseColorTexture: 'pbr_baseColor', normalTexture: 'pbr_normal' }],
        instances: [{ name: 'cube', asset: 'cube', material: 'm' }],
    });

    return { bytes: built.buffer, mipCaches, textureBytes, stats: built.stats as never };
}

describe('#1060-A：VWP1 内嵌离线 VTCM + AVIF→VTC1 批量链路', () =>
{
    it('VWP1 内嵌 VTCM 打包/解析/前缀/字节视图与旧包兼容', () =>
    {
        const { bytes, mipCaches } = buildEmbeddedWorld();
        const vr = verifyVwp1Structure(bytes, { decodeEmbedded: true });

        expect(vr.ok).toBe(true);
        const world = parseVwp1(new Uint8Array(bytes));
        const base = world.textureMap.get('pbr_baseColor')!;

        expect(base.mipCache?.length).toBe(mipCaches.get('pbr_baseColor')!.byteLength);
        expect(Buffer.compare(Buffer.from(world.getTextureMipCacheBytes('pbr_baseColor')!), Buffer.from(mipCaches.get('pbr_baseColor')!))).toBe(0);
        expect(Buffer.compare(Buffer.from(world.getTextureMipCacheBytes('pbr_normal')!), Buffer.from(mipCaches.get('pbr_normal')!))).toBe(0);
        expect(world.manifest.textures[0]).toMatchObject({ id: 'pbr_baseColor', mipCache: { offset: base.mipCache!.offset, length: base.mipCache!.length } });
        // 稀疏前缀：只含头/表也能解析 mipCache 元数据（不读 blob 字节）
        const prefix = new Uint8Array(bytes.subarray(0, world.header.blobRegionOffset));
        const sparse = parseVwp1Prefix(prefix, bytes.length);

        expect(sparse.textureMap.get('pbr_baseColor')?.mipCache?.length).toBe(base.mipCache!.length);
        expect(sparse.getTextureMipCacheBytes('pbr_baseColor')).toBeNull();
        // 损坏 VTCM 载荷：结构校验 CRC 拒绝
        const bad = Buffer.from(bytes);

        bad[base.mipCache!.offset + 45] ^= 0xff;
        expect(verifyVwp1Structure(bad).ok).toBe(false);
        // 旧包（world_demo.vwp1 无 mipCache）保持兼容
        const oldWorld = parseVwp1(new Uint8Array(readFileSync(`${resourcesDir}world/world_demo.vwp1`)));

        expect(oldWorld.textures.every((t) => t.mipCache === undefined)).toBe(true);
        expect(oldWorld.getTextureMipCacheBytes('pbr_baseColor')).toBeNull();
    });

    it('loadVirtualWorldAsset 暴露内嵌 VTCM 字节与统计（按 blob 偏移共享）', async () =>
    {
        const { bytes, mipCaches } = buildEmbeddedWorld();
        const loaded = await loadVirtualWorldAsset('test://vtcm-world', {
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(new Uint8Array(bytes)), fetchMs: 0 }),
            loadAssets: false,
            loadTextures: false,
        });

        expect(loaded.textureMipCaches.size).toBe(2);
        expect(loaded.stats.textureMipCacheCount).toBe(2);
        expect(loaded.stats.textureMipCacheBytes).toBe([...mipCaches.values()].reduce((s, b) => s + b.byteLength, 0));
        for (const [id, cache] of mipCaches)
        {
            expect(Buffer.compare(Buffer.from(loaded.textureMipCaches.get(id)!), Buffer.from(cache))).toBe(0);
        }
    });

    it('createPbrMaterialFromVtc1Bytes：pregen 直接使用内嵌 VTCM（0 Worker/0 主线程阻塞/同步等价），损坏回退', async () =>
    {
        const bc1 = makeVtc1(16, 16, 1, 0, 0, 11);
        const bc5 = makeVtc1(16, 16, 2, 1, 1, 22);
        const bc4x3 = makeVtc1(16, 16, 3, 2, 1, 33);
        const textureBytes = new Map<string, Uint8Array>([
            ['baseColor', bc1], ['normal', bc5], ['orm', bc4x3], ['emissive', bc1],
        ]);
        const mipCacheBytes = new Map<string, Uint8Array>([
            ['baseColor', buildVtc1MipCache(bc1)],
            ['normal', buildVtc1MipCache(bc5)],
            ['orm', buildVtc1MipCache(bc4x3)],
            ['emissive', buildVtc1MipCache(bc1)],
        ]);
        const material = { baseColorTexture: 'baseColor', normalTexture: 'normal', ormTexture: 'orm', emissiveTexture: 'emissive' };

        for (const mipMode of ['pregen', 'auto'] as const)
        {
            const built = await createPbrMaterialFromVtc1Bytes({
                material,
                textureBytes,
                mipCacheBytes,
                hasBcFeature: true,
                preferCompressedGpuFormat: true,
                mipMode,
            });

            expect(built.stats.gpuDirectChannels).toBe(4);
            expect(built.stats.mip.pregenHits).toBe(4);
            expect(built.stats.mip.pregenBytes).toBe([...mipCacheBytes.values()].reduce((s, b) => s + b.byteLength, 0));
            expect(built.stats.mip.workerJobs).toBe(0);
            expect(built.stats.mip.mainThreadBlockMs).toBe(0);
            expect(built.stats.mip.syncFallbacks).toBe(0);
            expect(built.stats.channels.every((c) => c.gpu?.mipSource === 'pregen')).toBe(true);
        }
        // 同步生成 mip 作为对照：GPU 字节与 mip 载荷一致
        const sync = await createPbrMaterialFromVtc1Bytes({ material, textureBytes, hasBcFeature: true, preferCompressedGpuFormat: true, mipMode: 'sync' });
        const pregen = await createPbrMaterialFromVtc1Bytes({ material, textureBytes, mipCacheBytes, hasBcFeature: true, preferCompressedGpuFormat: true, mipMode: 'pregen' });

        expect(pregen.stats.gpuBytes).toBe(sync.stats.gpuBytes);
        // 损坏内嵌缓存：不抛错，回退到 Worker/同步 mip（pregenHits=0）
        const badCaches = new Map(mipCacheBytes);

        badCaches.set('baseColor', new Uint8Array(mipCacheBytes.get('baseColor')!).fill(0));
        const fallback = await createPbrMaterialFromVtc1Bytes({
            material,
            textureBytes,
            mipCacheBytes: badCaches,
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: 'pregen',
            mipWorkerPool: null,
        });

        expect(fallback.stats.mip.pregenHits).toBe(3);
        expect(fallback.stats.channels.every((c) => c.gpu?.mipSource === 'pregen' || c.gpu?.mipSource === 'sync')).toBe(true);
    });

    it('world-streaming：按需 Range 取回内嵌 VTCM，缓存按贴图 id 暴露且 206（不重复请求）', async () =>
    {
        const { bytes, mipCaches } = buildEmbeddedWorld();
        const dir = mkdtempSync(join(tmpdir(), 'vm1060a-vtcm-'));
        let server: { close: () => Promise<void> } | null = null;
        let world: { dispose: () => void } | null = null;

        try
        {
            writeFileSync(join(dir, 'vtcm.vwp1'), bytes);
            const started = await startRangeServer({ root: dir, enableRange: true });

            server = started;
            const opened = await openVwp1StreamingWorld({
                url: `${started.url}/vtcm.vwp1`,
                workerCount: 0,
                maxRetries: 0,
                retryDelayMs: 0,
            });

            expect(opened.kind).toBe('streaming');
            if (opened.kind !== 'streaming') return;
            world = opened.world;
            const decoded = await opened.world.loadTexture('pbr_baseColor');

            expect(decoded.width).toBe(128);
            expect(opened.world.textureMipCaches.size).toBe(1);
            expect(Buffer.compare(Buffer.from(opened.world.textureMipCaches.get('pbr_baseColor')!), Buffer.from(mipCaches.get('pbr_baseColor')!))).toBe(0);
            const st = opened.world.stats();

            expect(st.textureMipCacheCount).toBe(1);
            expect(st.textureMipCacheRequests).toBe(1);
            expect(st.textureMipCacheBytes).toBe(mipCaches.get('pbr_baseColor')!.byteLength);
            expect(st.textureMipCacheFailures).toBe(0);
            expect(st.rangeRequestsFailed).toBe(0);
            // 二次 loadTexture 命中缓存：不再发 Range
            const before = opened.world.stats().rangeRequestsTotal;

            await opened.world.loadTexture('pbr_baseColor');
            expect(opened.world.stats().rangeRequestsTotal).toBe(before);
        }
        finally
        {
            world?.dispose();
            if (server) await server.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('N3/N1：重复内容贴图共享 VTCM 偏移与去重统计；并发 loadTexture 同偏移 in-flight 只发 1 次 Range', async () =>
    {
        const { bytes, mipCaches, stats } = buildEmbeddedWorld({ duplicate: true });
        const vr = verifyVwp1Structure(bytes, { decodeEmbedded: true });

        expect(vr.ok).toBe(true);
        const parsed = parseVwp1(new Uint8Array(bytes));
        const a = parsed.textureMap.get('pbr_baseColor')!;
        const dup = parsed.textureMap.get('pbr_baseColor_dup')!;

        expect(a.mipCache).toBeTruthy();
        expect(dup.mipCache).toBeTruthy();
        expect(dup.mipCache!.offset).toBe(a.mipCache!.offset);
        expect(dup.mipCache!.length).toBe(a.mipCache!.length);
        expect(dup.offset).toBe(a.offset);
        expect(stats.breakdown.mipCachesBytes).toBe(mipCaches.get('pbr_baseColor')!.byteLength + mipCaches.get('pbr_normal')!.byteLength);
        expect(stats.textureOffsets.pbr_baseColor.mipCache!.offset).toBe(stats.textureOffsets.pbr_baseColor_dup.mipCache!.offset);
        // 流式：同偏移两贴图并发加载，VTCM Range 只发 1 次且两 id 共享同一缓存字节
        const dir = mkdtempSync(join(tmpdir(), 'vm1060a-dup-'));
        let server: { close: () => Promise<void> } | null = null;
        let world: { dispose: () => void } | null = null;

        try
        {
            writeFileSync(join(dir, 'dup.vwp1'), bytes);
            const started = await startRangeServer({ root: dir, enableRange: true });

            server = started;
            const opened = await openVwp1StreamingWorld({
                url: `${started.url}/dup.vwp1`,
                workerCount: 0,
                maxRetries: 0,
                retryDelayMs: 0,
            });

            expect(opened.kind).toBe('streaming');
            if (opened.kind !== 'streaming') return;
            world = opened.world;
            const [d1, d2] = await Promise.all([
                opened.world.loadTexture('pbr_baseColor'),
                opened.world.loadTexture('pbr_baseColor_dup'),
            ]);

            expect(d1.width).toBe(128);
            expect(d2.width).toBe(128);
            expect(opened.world.textureMipCaches.size).toBe(2);
            expect(Buffer.compare(
                Buffer.from(opened.world.textureMipCaches.get('pbr_baseColor')!),
                Buffer.from(opened.world.textureMipCaches.get('pbr_baseColor_dup')!),
            )).toBe(0);
            const st = opened.world.stats();

            expect(st.textureMipCacheRequests).toBe(1);
            expect(st.textureMipCacheCount).toBe(2);
            expect(st.textureMipCacheBytes).toBe(mipCaches.get('pbr_baseColor')!.byteLength);
            expect(st.textureMipCacheFailures).toBe(0);
            expect(st.rangeRequestsFailed).toBe(0);
        }
        finally
        {
            world?.dispose();
            if (server) await server.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('AVIF 批量工具语义推断与 world spec 贴图匹配（orm 不误匹配 normal）', () =>
    {
        expect(inferAvifTextureDef('baseColor.avif')).toMatchObject({ key: 'baseColor', semantic: 0, encoding: 1, colorSpace: 0 });
        expect(inferAvifTextureDef('normal.avif')).toMatchObject({ key: 'normal', semantic: 1, encoding: 2, colorSpace: 1 });
        expect(inferAvifTextureDef('orm.avif')).toMatchObject({ key: 'orm', semantic: 2, encoding: 3, colorSpace: 1 });
        expect(inferAvifTextureDef('emissive.avif')).toMatchObject({ key: 'emissive', semantic: 3, encoding: 1, colorSpace: 0 });
        const baseSpec = {
            worldId: 'w',
            textures: [
                { id: 'pbr_baseColor' },
                { id: 'pbr_normal' },
                { id: 'pbr_orm' },
                { id: 'pbr_emissive' },
            ],
        };
        const converted = ['baseColor', 'normal', 'orm', 'emissive'].map((name) =>
        {
            const def = inferAvifTextureDef(`${name}.avif`);

            return { ...def, outVtc1: `/out/${name}.vtc1` };
        });
        const spec = applyConvertedTexturesToSpec(baseSpec, converted, '/out/world.spec.json', { withMipCache: true });

        expect(spec.textures.map((t: { id: string; vtc1: string; mipCache?: boolean }) => [t.id, t.vtc1, t.mipCache])).toEqual([
            ['pbr_baseColor', 'baseColor.vtc1', true],
            ['pbr_normal', 'normal.vtc1', true],
            ['pbr_orm', 'orm.vtc1', true],
            ['pbr_emissive', 'emissive.vtc1', true],
        ]);
    });
});
