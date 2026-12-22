/**
 * VWP1（Virtual World Package v1）离线打包/校验（feng3d 原创，MIT）。
 *
 * 多资产世界包：单文件自包含多个 VGC1 虚拟几何资产 + 多个 VTC1 PBR 贴图 + 材质/实例 +
 * 确定性 JSON manifest；每个内嵌 `.vgc` 保持原始字节（VGC1 内部 SliceDir/页边界/CRC 不变），
 * 在文件内按 64 B 对齐存放，世界级绝对 Range 偏移 = asset.offset + slice.byteOffset，
 * 与 #1059 的 HTTP Range/页/slice 契约直接兼容（详见 docs/virtual-mesh-world.md）。
 *
 * 布局（little-endian，各段 64 B 对齐）：
 *   Header 256 B -> Manifest JSON -> AssetTable -> TextureTable -> MaterialTable ->
 *   InstanceTable -> BlobRegion（assets .vgc + textures .vtc1，逐个 64 B 对齐）。
 */
import crypto from 'node:crypto';
import { VTC1_ENC_BC4X3_RGB, VTC1_ENC_BC5_RG, VTC1_MAGIC, VTC1_SEM_ORM, decodeVtc1, vtc1Crc32 } from './vtc1.mjs';
import { VGC1_MAGIC, crc32, verifyVgc1Structure } from './vgc-codec.mjs';
import { verifyVtc1MipCacheOffline } from './vtc1-mip-cache.mjs';
import { parseAvifContainer } from './avif-vwp1-meta.mjs';

const VWP1_VTCM_MAGIC = 0x4d435456; // "VTCM"
const VWP1_ENC_AVIF = 4;

export const VWP1_MAGIC = 0x31505756; // "VWP1"
export const VWP1_MAJOR = 1;
export const VWP1_MINOR = 0;
export const VWP1_HEADER_BYTES = 256;
export const VWP1_ALIGNMENT = 64;
export const VWP1_MANIFEST_FORMAT = 'f3d-vwp1-manifest/1';
export const VWP1_GENERATOR = 'feng3d-tools/vgm-offline/pack-vwp1@1.0';
export const VWP1_NO_TEXTURE = 0xffff;

function readU32(buf, off)
{
    return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function readU64(buf, off)
{
    return Number(buf.readBigUInt64LE(off));
}

function writeU32(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
    buf[off + 2] = (v >>> 16) & 0xff;
    buf[off + 3] = (v >>> 24) & 0xff;
}

function writeU64(buf, off, v)
{
    buf.writeBigUInt64LE(BigInt(v >>> 0) + (BigInt(Math.floor(v / 4294967296)) << 32n), off);
}

function writeU16(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
}

function alignUp(v, a)
{
    return Math.ceil(v / a) * a;
}

function sha256Hex(bytes)
{
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writeStringWithLen16(arr, str)
{
    const b = Buffer.from(str, 'utf8');

    if (b.length > 0xffff) throw new Error(`VWP1 字符串过长：${str.slice(0, 32)}…`);
    const len = Buffer.allocUnsafe(2);

    len.writeUInt16LE(b.length, 0);
    arr.push(len, b);
}

function vgcHeaderSummary(bytes)
{
    if (bytes.length < 256 || readU32(bytes, 0) !== VGC1_MAGIC) throw new Error('VWP1 内嵌资产缺少 VGC1 magic');
    const major = bytes.readUInt16LE(4);
    const minor = bytes.readUInt16LE(6);

    if (major !== 1 || minor > 1) throw new Error(`VWP1 内嵌 VGC1 版本不支持：${major}.${minor}`);

    return {
        sourceTriangles: readU32(bytes, 28),
        totalPages: readU32(bytes, 16),
        rootPageCount: readU32(bytes, 20),
        sliceCount: readU32(bytes, 100),
        pagesPerSlice: readU32(bytes, 60),
        metadataCodec: readU32(bytes, 156),
    };
}

function vtc1HeaderSummary(bytes)
{
    if (bytes.length < 64 || readU32(bytes, 0) !== VTC1_MAGIC) throw new Error('VWP1 内嵌贴图缺少 VTC1 magic');

    return {
        width: readU32(bytes, 8),
        height: readU32(bytes, 12),
        encoding: bytes[16],
        semantic: bytes[17],
        colorSpace: bytes[18],
        flags: bytes[19],
        payloadBytes: readU32(bytes, 24),
        rawBytes: readU32(bytes, 28),
    };
}

/**
 * 构建 VWP1 世界包。
 *
 * @param {{
 *   worldId: string, title?: string, description?: string,
 *   assets: Array<{ id: string, bytes: Uint8Array, source?: object }>,
 *   textures?: Array<{ id: string, bytes: Uint8Array }>,
 *   materials?: Array<object>,
 *   instances?: Array<object>,
 *   generator?: string,
 * }} input
 */
export function buildVwp1(input)
{
    const t0 = performance.now();

    if (!input.worldId || !/^[A-Za-z0-9_.-]+$/.test(input.worldId)) throw new Error(`VWP1 非法 worldId：${input.worldId}`);
    const assets = (input.assets || []).map((a) =>
    {
        const bytes = Buffer.isBuffer(a.bytes) ? a.bytes : Buffer.from(a.bytes.buffer, a.bytes.byteOffset, a.bytes.byteLength);

        return { id: a.id, bytes, summary: vgcHeaderSummary(bytes), sha256: sha256Hex(bytes), crc32: crc32(bytes), ...a };
    });
    const textures = (input.textures || []).map((t) =>
    {
        const bytes = Buffer.isBuffer(t.bytes) ? t.bytes : Buffer.from(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength);
        // #1060 Phase F-B：VWP1 AVIF 直存（encoding=4，blob 区原始 AVIF；与 VTCM/mipCache 互斥）
        if (t.format === 'avif' || t.encoding === VWP1_ENC_AVIF)
        {
            if ((t.mipCache !== undefined && t.mipCache !== null && t.mipCache !== false) || t.mipCacheBytes)
            {
                throw new Error(`VWP1 贴图 ${t.id}：AVIF 直存与 mipCache（VTCM）互斥`);
            }
            const info = parseAvifContainer(bytes);
            const semantic = t.semantic ?? 0;
            const colorSpace = t.colorSpace ?? 0;

            if (![0, 1, 2, 3, 4].includes(semantic)) throw new Error(`VWP1 贴图 ${t.id} 语义非法：${semantic}`);
            if (![0, 1].includes(colorSpace)) throw new Error(`VWP1 贴图 ${t.id} 色彩空间非法：${colorSpace}`);

            return {
                id: t.id,
                bytes,
                summary: { width: info.width, height: info.height, encoding: VWP1_ENC_AVIF, semantic, colorSpace, rawBytes: bytes.length, payloadBytes: bytes.length, flags: 0 },
                decoded: null,
                sha256: sha256Hex(bytes),
                crc32: crc32(bytes),
                mipCacheBytes: null,
                mipCacheSha256: null,
                mipCacheCrc32: 0,
                mipCacheInfo: null,
                isAvif: true,
                avifInfo: info,
            };
        }
        const v = verifyVtc1StructureSafe(bytes);

        if (!v.ok) throw new Error(`VWP1 贴图 ${t.id} 非法：${v.error}`);
        const dec = decodeVtc1(bytes);
        let rawCache = t.mipCache ?? t.mipCacheBytes ?? null;
        let mipCacheBytes = null;
        let mipCacheSha256 = null;
        let mipCacheCrc32 = 0;
        let mipCacheInfo = null;

        if (rawCache !== null && rawCache !== undefined)
        {
            if (rawCache === false) rawCache = null;
            else
            {
                mipCacheBytes = Buffer.isBuffer(rawCache) ? rawCache : Buffer.from(rawCache.buffer, rawCache.byteOffset, rawCache.byteLength);
                mipCacheInfo = verifyVtc1MipCacheOffline(mipCacheBytes, bytes);
                mipCacheSha256 = sha256Hex(mipCacheBytes);
                mipCacheCrc32 = crc32(mipCacheBytes);
            }
        }

        // #212 ORM Cb-null 固定金属度：ORM 语义仅允许 BC4X3_RGB（RGB metalness）或 BC5_RG（两通道 AO/roughness + 材质 scalar）
        if (dec.semantic === VTC1_SEM_ORM && dec.encoding !== VTC1_ENC_BC4X3_RGB && dec.encoding !== VTC1_ENC_BC5_RG)
        {
            throw new Error(`VWP1 贴图 ${t.id}：ORM 语义仅支持 BC4X3_RGB（RGB metalness）或 BC5_RG（Cb-null 固定金属度两通道），实际 encoding=${dec.encoding}`);
        }
        const derivedOrmCbNull = dec.semantic === VTC1_SEM_ORM && dec.encoding === VTC1_ENC_BC5_RG;

        if (t.ormCbNull !== undefined && t.ormCbNull !== derivedOrmCbNull)
        {
            throw new Error(`VWP1 贴图 ${t.id} ormCbNull=${t.ormCbNull} 与 VTC1 条目（semantic=${dec.semantic}, encoding=${dec.encoding}）不一致`);
        }

        return { id: t.id, bytes, summary: vtc1HeaderSummary(bytes), decoded: dec, sha256: sha256Hex(bytes), crc32: vtc1Crc32(bytes), mipCacheBytes, mipCacheSha256, mipCacheCrc32, mipCacheInfo, ormCbNull: derivedOrmCbNull };
    });

    const dup = (arr, kind) =>
    {
        const seen = new Set();

        for (const x of arr)
        {
            if (!x.id || !/^[A-Za-z0-9_.-]+$/.test(x.id)) throw new Error(`VWP1 非法${kind} id：${x.id}`);
            if (seen.has(x.id)) throw new Error(`VWP1 重复${kind} id：${x.id}`);
            seen.add(x.id);
        }
    };

    dup(assets, '资产');
    dup(textures, '贴图');
    if (assets.length === 0) throw new Error('VWP1 至少需要 1 个资产');
    if (assets.length > 0xffff || textures.length > 0xffff) throw new Error('VWP1 资产/贴图数量超出 u16 索引范围');

    // Phase C：内容级贴图去重（相同 sha256 的贴图条目共享同一 blob 偏移；非重复世界输出逐字节不变）
    const dedupeTextures = input.dedupeTextures !== false;
    const uniqueTextures = [];
    const texBySha = new Map();
    const logicalTexturesBytes = textures.reduce((s, t) => s + t.bytes.length, 0);

    for (const t of textures)
    {
        if (dedupeTextures && texBySha.has(t.sha256))
        {
            const blob = texBySha.get(t.sha256);

            // 相同 VTC1 的 VTCM 缓存确定性一致：若任一条目带缓存则共享；显式不一致直接拒绝
            if (t.mipCacheBytes && blob.mipCacheBytes && t.mipCacheSha256 !== blob.mipCacheSha256)
            {
                throw new Error(`VWP1 贴图 ${t.id} 与同内容贴图 ${blob.id} 的 mipCache 不一致`);
            }
            if (t.mipCacheBytes && !blob.mipCacheBytes)
            {
                blob.mipCacheBytes = t.mipCacheBytes;
                blob.mipCacheSha256 = t.mipCacheSha256;
                blob.mipCacheCrc32 = t.mipCacheCrc32;
                blob.mipCacheInfo = t.mipCacheInfo;
            }
            t.mipCacheBytes = blob.mipCacheBytes;
            t.mipCacheSha256 = blob.mipCacheSha256;
            t.mipCacheCrc32 = blob.mipCacheCrc32;
            t.mipCacheInfo = blob.mipCacheInfo;
            t.blob = blob;
            t.deduped = true;
        }
        else
        {
            t.blob = t;
            t.deduped = false;
            uniqueTextures.push(t);
            texBySha.set(t.sha256, t);
        }
    }
    const uniqueTexturesBytes = uniqueTextures.reduce((s, t) => s + t.bytes.length, 0);
    const uniqueMipCacheBytes = uniqueTextures.reduce((s, t) => s + (t.mipCacheBytes ? t.mipCacheBytes.length : 0), 0);
    const dedupeSavedBytes = logicalTexturesBytes - uniqueTexturesBytes;
    const dedupeSummary = {
        enabled: dedupeTextures,
        textureEntries: textures.length,
        uniqueTextures: uniqueTextures.length,
        duplicateEntries: textures.length - uniqueTextures.length,
        logicalBytes: logicalTexturesBytes,
        storedBytes: uniqueTexturesBytes,
        savedBytes: dedupeSavedBytes,
    };

    // 材质与实例校验（id → index 映射，缺省引用必须存在）
    const texIndex = new Map(textures.map((t, i) => [t.id, i]));
    const assetIndex = new Map(assets.map((a, i) => [a.id, i]));
    const materials = (input.materials || []).map((m) =>
    {
        if (!m.id || !/^[A-Za-z0-9_.-]+$/.test(m.id)) throw new Error(`VWP1 非法材质 id：${m.id}`);
        const refs = {};

        for (const key of ['baseColorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture'])
        {
            if (m[key] !== undefined && m[key] !== null)
            {
                if (!texIndex.has(m[key])) throw new Error(`VWP1 材质 ${m.id} 引用不存在贴图 ${m[key]}`);

                refs[key] = texIndex.get(m[key]);
            }
            else
            {
                refs[key] = VWP1_NO_TEXTURE;
            }
        }

        const ormTex = refs.ormTexture !== VWP1_NO_TEXTURE ? textures[refs.ormTexture] : null;
        const ormCbNull = !!ormTex && ormTex.ormCbNull === true;
        let metallicFactor = m.metallicFactor;

        if (metallicFactor === undefined || metallicFactor === null) metallicFactor = ormCbNull ? 0 : 1;
        if (typeof metallicFactor !== 'number' || !Number.isFinite(metallicFactor) || metallicFactor < 0 || metallicFactor > 1)
        {
            throw new Error(`VWP1 材质 ${m.id} metallicFactor 必须是 0..1 的有限数：${m.metallicFactor}`);
        }

        return {
            id: m.id,
            ...refs,
            baseColorFactor: m.baseColorFactor || [1, 1, 1, 1],
            metallicFactor,
            roughnessFactor: m.roughnessFactor ?? 1,
            emissiveStrength: m.emissiveStrength ?? 1,
            flags: (m.doubleSided ? 1 : 0),
        };
    });
    const matIndex = new Map(materials.map((m, i) => [m.id, i]));
    const instances = (input.instances || []).map((inst, i) =>
    {
        const name = inst.name || `${inst.asset}_${i}`;

        if (!assetIndex.has(inst.asset)) throw new Error(`VWP1 实例 ${name} 引用不存在资产 ${inst.asset}`);
        if (inst.material !== undefined && inst.material !== null && !matIndex.has(inst.material)) throw new Error(`VWP1 实例 ${name} 引用不存在材质 ${inst.material}`);

        return {
            name,
            assetIndex: assetIndex.get(inst.asset),
            materialIndex: inst.material !== undefined && inst.material !== null ? matIndex.get(inst.material) : VWP1_NO_TEXTURE,
            translation: inst.translation || [0, 0, 0],
            rotation: inst.rotation || [0, 0, 0, 1],
            scale: inst.scale || [1, 1, 1],
        };
    });

    // 1) 构建固定/变长表（先用占位偏移构建内容，随后按布局回填绝对偏移）
    const manifestBase = {
        format: VWP1_MANIFEST_FORMAT,
        worldId: input.worldId,
        title: input.title || input.worldId,
        description: input.description || '',
        generator: input.generator || VWP1_GENERATOR,
        pagesPerSlice: input.pagesPerSlice ?? 4,
        assets: assets.map((a) => ({
            id: a.id,
            source: a.source || null,
            bytes: a.bytes.length,
            sha256: a.sha256,
            crc32: a.crc32,
            sourceTriangles: a.summary.sourceTriangles,
            totalPages: a.summary.totalPages,
            rootPageCount: a.summary.rootPageCount,
            sliceCount: a.summary.sliceCount,
            pagesPerSlice: a.summary.pagesPerSlice,
            metadataCodec: a.summary.metadataCodec,
        })),
        textures: textures.map((t) => ({
            id: t.id,
            bytes: t.bytes.length,
            sha256: t.sha256,
            crc32: t.crc32,
            width: t.summary.width,
            height: t.summary.height,
            encoding: t.summary.encoding,
            semantic: t.summary.semantic,
            colorSpace: t.summary.colorSpace,
            rawBytes: t.summary.rawBytes,
            ...(t.isAvif ? { avif: {
                width: t.summary.width,
                height: t.summary.height,
                colorSpace: t.summary.colorSpace,
                semantic: t.summary.semantic,
                ...(t.avifInfo.hasAlpha ? { hasAlpha: true } : {}),
                ...(t.avifInfo.av1Profile !== null ? { av1Profile: t.avifInfo.av1Profile } : {}),
            } } : {}),
            ...(t.ormCbNull ? { ormCbNull: true } : {}),
            ...(t.mipCacheBytes ? { mipCache: { offset: 0, length: t.mipCacheBytes.length, crc32: t.mipCacheCrc32, sha256: t.mipCacheSha256 } } : {}),
        })),
        materials,
        instances,
        fallback: { mode: 'static-full-file', rangeCompat: 'vgc1-slice-unaligned-relative' },
        // 仅在发生贴图去重时写入，避免改变无重复世界（如 world_demo）的字节布局
        ...(dedupeSavedBytes > 0 ? { dedupe: dedupeSummary } : {}),
    };

    // 2) 表字节（偏移字段后回填）
    const assetEntryOffsets = [];
    const assetTableParts = [];
    let assetTableLen = 0;

    for (const a of assets)
    {
        assetEntryOffsets.push(assetTableLen);
        const parts = [];
        const idLen = Buffer.from(a.id, 'utf8').length;
        const head = Buffer.allocUnsafe(2 + idLen + 68);
        let o = 0;

        writeU16(head, o, idLen); o += 2;
        Buffer.from(a.id, 'utf8').copy(head, o); o += idLen;
        // offset u64 @ o, length u32 @ o+8, crc32 u32 @ o+12, sha256 32 @ o+16,
        // sourceTriangles @ o+48, totalPages @ o+52, rootPageCount @ o+56, sliceCount @ o+60, pagesPerSlice @ o+64
        writeU32(head, o + 8, a.bytes.length);
        writeU32(head, o + 12, a.crc32);
        Buffer.from(a.sha256, 'hex').copy(head, o + 16);
        writeU32(head, o + 48, a.summary.sourceTriangles);
        writeU32(head, o + 52, a.summary.totalPages);
        writeU32(head, o + 56, a.summary.rootPageCount);
        writeU32(head, o + 60, a.summary.sliceCount);
        writeU32(head, o + 64, a.summary.pagesPerSlice);
        parts.push(head);
        assetTableParts.push(head);
        assetTableLen += head.length;
        void parts;
    }
    const assetTable = Buffer.concat(assetTableParts);

    const textureEntryOffsets = [];
    const textureTableParts = [];
    let textureTableLen = 0;

    for (const t of textures)
    {
        textureEntryOffsets.push(textureTableLen);
        const idLen = Buffer.from(t.id, 'utf8').length;
        const head = Buffer.allocUnsafe(2 + idLen + 68);
        let o = 0;

        writeU16(head, o, idLen); o += 2;
        Buffer.from(t.id, 'utf8').copy(head, o); o += idLen;
        // offset u64 @ o, length u32 @ o+8, crc32 u32 @ o+12, sha256 32 @ o+16,
        // width @ o+48, height @ o+52, rawBytes @ o+56, payloadBytes @ o+60, encoding/semantic/colorSpace/flags @ o+64..68
        writeU32(head, o + 8, t.bytes.length);
        writeU32(head, o + 12, t.crc32);
        Buffer.from(t.sha256, 'hex').copy(head, o + 16);
        writeU32(head, o + 48, t.summary.width);
        writeU32(head, o + 52, t.summary.height);
        writeU32(head, o + 56, t.summary.rawBytes);
        writeU32(head, o + 60, t.summary.payloadBytes);
        head[o + 64] = t.summary.encoding;
        head[o + 65] = t.summary.semantic;
        head[o + 66] = t.summary.colorSpace;
        head[o + 67] = t.summary.flags;
        textureTableParts.push(head);
        textureTableLen += head.length;
    }
    const textureTable = Buffer.concat(textureTableParts);

    const materialTableParts = [];

    for (const m of materials)
    {
        const idLen = Buffer.from(m.id, 'utf8').length;
        const head = Buffer.allocUnsafe(2 + idLen + 40);
        let o = 0;

        writeU16(head, o, idLen); o += 2;
        Buffer.from(m.id, 'utf8').copy(head, o); o += idLen;
        writeU16(head, o, m.baseColorTexture); o += 2;
        writeU16(head, o, m.normalTexture); o += 2;
        writeU16(head, o, m.ormTexture); o += 2;
        writeU16(head, o, m.emissiveTexture); o += 2;
        for (let k = 0; k < 4; k++) head.writeFloatLE(m.baseColorFactor[k], o + k * 4);
        o += 16;
        head.writeFloatLE(m.metallicFactor, o); o += 4;
        head.writeFloatLE(m.roughnessFactor, o); o += 4;
        head.writeFloatLE(m.emissiveStrength, o); o += 4;
        writeU32(head, o, m.flags); o += 4;
        materialTableParts.push(head);
    }
    const materialTable = Buffer.concat(materialTableParts);
    const instanceTableParts = [];

    for (const inst of instances)
    {
        const nameLen = Buffer.from(inst.name, 'utf8').length;
        const head = Buffer.allocUnsafe(2 + nameLen + 44);
        let o = 0;

        writeU16(head, o, nameLen); o += 2;
        Buffer.from(inst.name, 'utf8').copy(head, o); o += nameLen;
        writeU16(head, o, inst.assetIndex); o += 2;
        writeU16(head, o, inst.materialIndex); o += 2;
        for (let k = 0; k < 3; k++) head.writeFloatLE(inst.translation[k], o + k * 4);
        o += 12;
        for (let k = 0; k < 4; k++) head.writeFloatLE(inst.rotation[k], o + k * 4);
        o += 16;
        for (let k = 0; k < 3; k++) head.writeFloatLE(inst.scale[k], o + k * 4);
        o += 12;
        instanceTableParts.push(head);
    }
    const instanceTable = Buffer.concat(instanceTableParts);

    // 3) 布局：Header | Manifest | tables | BlobRegion（manifest 含回填偏移，迭代到长度稳定）
    const manifestOffset = VWP1_HEADER_BYTES;
    let layout = null;

    manifestBase.assets = manifestBase.assets.map((m) => ({ ...m, offset: 0, length: 0 }));
    manifestBase.textures = manifestBase.textures.map((m) => ({ ...m, offset: 0, length: 0 }));
    manifestBase.blobRegionOffset = 0;
    manifestBase.fileBytes = 0;

    for (let iter = 0; iter < 8; iter++)
    {
        const probe = Buffer.from(JSON.stringify(manifestBase, null, 2) + '\n', 'utf8');
        const assetTableOffset = alignUp(manifestOffset + probe.length, VWP1_ALIGNMENT);
        const textureTableOffset = alignUp(assetTableOffset + assetTable.length, VWP1_ALIGNMENT);
        const materialTableOffset = alignUp(textureTableOffset + textureTable.length, VWP1_ALIGNMENT);
        const instanceTableOffset = alignUp(materialTableOffset + materialTable.length, VWP1_ALIGNMENT);
        const blobRegionOffset = alignUp(instanceTableOffset + instanceTable.length, VWP1_ALIGNMENT);
        let cursor = blobRegionOffset;

        for (const a of assets)
        {
            a.offset = cursor;
            cursor = alignUp(cursor + a.bytes.length, VWP1_ALIGNMENT);
        }
        for (const t of uniqueTextures)
        {
            t.offset = cursor;
            cursor = alignUp(cursor + t.bytes.length, VWP1_ALIGNMENT);
            if (t.mipCacheBytes)
            {
                t.mipCacheOffset = cursor;
                cursor = alignUp(cursor + t.mipCacheBytes.length, VWP1_ALIGNMENT);
            }
        }
        for (const t of textures) t.offset = t.blob.offset;
        let lastEnd = blobRegionOffset;

        for (const a of assets) lastEnd = Math.max(lastEnd, a.offset + a.bytes.length);
        for (const t of uniqueTextures)
        {
            lastEnd = Math.max(lastEnd, t.offset + t.bytes.length);
            if (t.mipCacheBytes) lastEnd = Math.max(lastEnd, t.mipCacheOffset + t.mipCacheBytes.length);
        }
        const nextManifest = {
            ...manifestBase,
            blobRegionOffset,
            fileBytes: lastEnd,
            assets: manifestBase.assets.map((m, i) => ({ ...m, offset: assets[i].offset, length: assets[i].bytes.length })),
            textures: manifestBase.textures.map((m, i) => ({
                ...m,
                offset: textures[i].blob.offset,
                length: textures[i].blob.bytes.length,
                ...(textures[i].blob.isAvif
                    ? { avif: {
                        offset: textures[i].blob.offset,
                        length: textures[i].blob.bytes.length,
                        width: textures[i].blob.summary.width,
                        height: textures[i].blob.summary.height,
                        crc32: textures[i].blob.crc32,
                        sha256: textures[i].blob.sha256,
                        colorSpace: textures[i].blob.summary.colorSpace,
                        semantic: textures[i].blob.summary.semantic,
                        ...(textures[i].blob.avifInfo.hasAlpha ? { hasAlpha: true } : {}),
                        ...(textures[i].blob.avifInfo.av1Profile !== null ? { av1Profile: textures[i].blob.avifInfo.av1Profile } : {}),
                    } }
                    : {}),
                ...(textures[i].blob.mipCacheBytes
                    ? { mipCache: { offset: textures[i].blob.mipCacheOffset, length: textures[i].blob.mipCacheBytes.length, crc32: textures[i].blob.mipCacheCrc32, sha256: textures[i].blob.mipCacheSha256 } }
                    : {}),
            })),
        };
        const nextJson = Buffer.from(JSON.stringify(nextManifest, null, 2) + '\n', 'utf8');

        manifestBase.blobRegionOffset = blobRegionOffset;
        manifestBase.fileBytes = lastEnd;
        manifestBase.assets = nextManifest.assets;
        manifestBase.textures = nextManifest.textures;
        if (nextJson.length === probe.length)
        {
            layout = {
                assetTableOffset, textureTableOffset, materialTableOffset, instanceTableOffset,
                blobRegionOffset, fileBytes: lastEnd, blobRegionBytes: lastEnd - blobRegionOffset, json: nextJson,
            };
            break;
        }
        if (iter === 7) throw new Error('VWP1 manifest 布局未收敛');
    }
    if (!layout) throw new Error('VWP1 manifest 布局失败');
    const { assetTableOffset, textureTableOffset, materialTableOffset, instanceTableOffset, blobRegionOffset, fileBytes, blobRegionBytes } = layout;
    const finalManifestJson = layout.json;

    // 回填 asset/texture 表 offset
    for (let i = 0; i < assets.length; i++)
    {
        const idLen = Buffer.from(assets[i].id, 'utf8').length;
        writeU64(assetTable, assetEntryOffsets[i] + 2 + idLen, assets[i].offset);
    }
    for (let i = 0; i < textures.length; i++)
    {
        const idLen = Buffer.from(textures[i].id, 'utf8').length;
        writeU64(textureTable, textureEntryOffsets[i] + 2 + idLen, textures[i].blob.offset);
    }

    // 5) 组装文件
    const out = Buffer.alloc(fileBytes);

    out.set(finalManifestJson, manifestOffset);
    out.set(assetTable, assetTableOffset);
    out.set(textureTable, textureTableOffset);
    out.set(materialTable, materialTableOffset);
    out.set(instanceTable, instanceTableOffset);
    for (const a of assets) out.set(a.bytes, a.offset);
    for (const t of uniqueTextures)
    {
        out.set(t.bytes, t.offset);
        if (t.mipCacheBytes) out.set(t.mipCacheBytes, t.mipCacheOffset);
    }

    const h = out.subarray(0, VWP1_HEADER_BYTES);
    const hasAvif = textures.some((t) => t.blob?.isAvif === true);
    const vwpMinor = hasAvif ? 1 : 0;

    writeU32(h, 0, VWP1_MAGIC);
    h.writeUInt16LE(VWP1_MAJOR, 4);
    h.writeUInt16LE(vwpMinor, 6);
    writeU32(h, 8, 0); // flags
    writeU32(h, 12, assets.length);
    writeU32(h, 16, textures.length);
    writeU32(h, 20, materials.length);
    writeU32(h, 24, instances.length);
    writeU64(h, 28, manifestOffset);
    writeU32(h, 36, finalManifestJson.length);
    writeU32(h, 40, crc32(finalManifestJson));
    writeU64(h, 44, assetTableOffset);
    writeU32(h, 52, assetTable.length);
    writeU32(h, 56, crc32(assetTable));
    writeU64(h, 60, textureTableOffset);
    writeU32(h, 68, textureTable.length);
    writeU32(h, 72, crc32(textureTable));
    writeU64(h, 76, materialTableOffset);
    writeU32(h, 84, materialTable.length);
    writeU32(h, 88, crc32(materialTable));
    writeU64(h, 92, instanceTableOffset);
    writeU32(h, 100, instanceTable.length);
    writeU32(h, 104, crc32(instanceTable));
    writeU64(h, 108, blobRegionOffset);
    writeU64(h, 116, blobRegionBytes);
    writeU32(h, 124, VWP1_HEADER_BYTES);
    writeU32(h, 128, VWP1_ALIGNMENT);
    writeU64(h, 132, assets.reduce((s, a) => s + a.bytes.length, 0));
    writeU64(h, 140, uniqueTexturesBytes);
    writeU64(h, 148, fileBytes);
    writeU32(h, 248, crc32(h, 0, 248));

    const packMs = performance.now() - t0;
    const sha256 = sha256Hex(out);
    const stats = {
        format: 'VWP1',
        version: `${VWP1_MAJOR}.${vwpMinor}`,
        worldId: input.worldId,
        bytes: fileBytes,
        sha256,
        assets: assets.length,
        textures: textures.length,
        materials: materials.length,
        instances: instances.length,
        breakdown: {
            header: VWP1_HEADER_BYTES,
            manifest: finalManifestJson.length,
            assetTable: assetTable.length,
            textureTable: textureTable.length,
            materialTable: materialTable.length,
            instanceTable: instanceTable.length,
            assetsBytes: assets.reduce((s, a) => s + a.bytes.length, 0),
            texturesBytes: uniqueTexturesBytes,
            mipCachesBytes: uniqueMipCacheBytes,
            texturesLogicalBytes: logicalTexturesBytes,
            alignmentPadding: fileBytes - (VWP1_HEADER_BYTES + finalManifestJson.length + assetTable.length + textureTable.length + materialTable.length + instanceTable.length + assets.reduce((s, a) => s + a.bytes.length, 0) + uniqueTexturesBytes + uniqueMipCacheBytes),
        },
        dedupe: dedupeSummary,
        assetOffsets: Object.fromEntries(assets.map((a) => [a.id, { offset: a.offset, length: a.bytes.length, slices: a.summary.sliceCount, pagesPerSlice: a.summary.pagesPerSlice }])),
        textureOffsets: Object.fromEntries(textures.map((t) => [t.id, {
            offset: t.blob.offset,
            length: t.blob.bytes.length,
            deduped: t.deduped,
            ...(t.blob.mipCacheBytes ? { mipCache: { offset: t.blob.mipCacheOffset, length: t.blob.mipCacheBytes.length, crc32: t.blob.mipCacheCrc32, sha256: t.blob.mipCacheSha256 } } : {}),
        }])),
        packMs,
    };

    return { buffer: out, manifest: manifestBase, stats };
}

function verifyVtc1StructureSafe(bytes)
{
    try
    {
        const dec = decodeVtc1(bytes);

        return { ok: true, decoded: dec };
    }
    catch (err)
    {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

/** 解析并校验 VWP1 结构/CRC/表/内嵌资产与贴图。 */
export function verifyVwp1Structure(input, options = {})
{
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const errors = [];
    const check = (cond, msg) =>
    {
        if (!cond) errors.push(msg);

        return cond;
    };

    if (!check(buf.length >= VWP1_HEADER_BYTES, `文件过短：${buf.length} B`)) return { ok: false, errors };
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const magic = dv.getUint32(0, true);

    check(magic === VWP1_MAGIC, `bad magic 0x${magic.toString(16)}`);
    check(dv.getUint16(4, true) === VWP1_MAJOR && dv.getUint16(6, true) <= 1, `bad version ${dv.getUint16(4, true)}.${dv.getUint16(6, true)}`);
    check(dv.getUint32(8, true) === 0, `unsupported flags 0x${dv.getUint32(8, true).toString(16)}`);
    check(dv.getUint32(124, true) === VWP1_HEADER_BYTES, `headerBytes=${dv.getUint32(124, true)}`);
    check(dv.getUint32(128, true) === VWP1_ALIGNMENT, `alignment=${dv.getUint32(128, true)}`);
    const storedHeaderCrc = dv.getUint32(248, true);

    check(crc32(buf, 0, 248) === storedHeaderCrc, 'header crc mismatch');
    const fileBytes = readU64(buf, 148);

    check(fileBytes === buf.length, `fileBytes ${fileBytes} != actual ${buf.length}`);
    const assetCount = dv.getUint32(12, true);
    const textureCount = dv.getUint32(16, true);
    const materialCount = dv.getUint32(20, true);
    const instanceCount = dv.getUint32(24, true);
    const manifestOffset = readU64(buf, 28);
    const manifestBytes = dv.getUint32(36, true);
    const manifestCrc = dv.getUint32(40, true);
    const assetTableOffset = readU64(buf, 44);
    const assetTableBytes = dv.getUint32(52, true);
    const textureTableOffset = readU64(buf, 60);
    const textureTableBytes = dv.getUint32(68, true);
    const materialTableOffset = readU64(buf, 76);
    const materialTableBytes = dv.getUint32(84, true);
    const instanceTableOffset = readU64(buf, 92);
    const instanceTableBytes = dv.getUint32(100, true);
    const blobRegionOffset = readU64(buf, 108);

    for (const [name, off, len] of [
        ['manifest', manifestOffset, manifestBytes],
        ['assetTable', assetTableOffset, assetTableBytes],
        ['textureTable', textureTableOffset, textureTableBytes],
        ['materialTable', materialTableOffset, materialTableBytes],
        ['instanceTable', instanceTableOffset, instanceTableBytes],
    ])
    {
        check(off % VWP1_ALIGNMENT === 0, `${name} offset not 64B aligned`);
        check(off >= VWP1_HEADER_BYTES && off + len <= buf.length, `${name} out of range`);
    }
    check(blobRegionOffset % VWP1_ALIGNMENT === 0 && blobRegionOffset <= buf.length, 'blobRegionOffset invalid');
    check(assetCount <= 0xffff && textureCount <= 0xffff && materialCount <= 0xfffe && instanceCount <= 0xffff, 'counts out of range');
    if (errors.length > 0) return { ok: false, errors };
    check(crc32(buf, manifestOffset, manifestOffset + manifestBytes) === manifestCrc, 'manifest crc mismatch');
    check(crc32(buf, assetTableOffset, assetTableOffset + assetTableBytes) === dv.getUint32(56, true), 'assetTable crc mismatch');
    check(crc32(buf, textureTableOffset, textureTableOffset + textureTableBytes) === dv.getUint32(72, true), 'textureTable crc mismatch');
    check(crc32(buf, materialTableOffset, materialTableOffset + materialTableBytes) === dv.getUint32(88, true), 'materialTable crc mismatch');
    check(crc32(buf, instanceTableOffset, instanceTableOffset + instanceTableBytes) === dv.getUint32(104, true), 'instanceTable crc mismatch');

    let manifest = null;

    try
    {
        manifest = JSON.parse(buf.subarray(manifestOffset, manifestOffset + manifestBytes).toString('utf8'));
        check(manifest && manifest.format === VWP1_MANIFEST_FORMAT, 'manifest format mismatch');
    }
    catch (err)
    {
        check(false, `manifest JSON parse failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const assetIds = [];
    let assetCursor = 0;

    for (let i = 0; i < assetCount; i++)
    {
        if (!check(assetCursor + 2 <= assetTableBytes, `asset ${i} idLen out of range`)) break;
        const base = assetTableOffset + assetCursor;
        const idLen = buf.readUInt16LE(base);

        assetCursor += 2;
        if (!check(assetCursor + idLen + 68 <= assetTableBytes, `asset ${i} entry truncated`)) break;
        const id = buf.subarray(base + 2, base + 2 + idLen).toString('utf8');
        const off = assetTableOffset + assetCursor;
        const fieldBase = off + idLen;

        assetCursor += idLen + 68;
        const offset = readU64(buf, fieldBase);
        const length = dv.getUint32(fieldBase + 8, true);
        const crc = dv.getUint32(fieldBase + 12, true);
        const sha = buf.subarray(fieldBase + 16, fieldBase + 48).toString('hex');

        check(/^[A-Za-z0-9_.-]+$/.test(id), `asset ${i} bad id`);
        check(!assetIds.includes(id), `duplicate asset id ${id}`);
        assetIds.push(id);
        check(offset % VWP1_ALIGNMENT === 0 && offset >= blobRegionOffset && offset + length <= buf.length, `asset ${id} range invalid`);
        if (offset + length <= buf.length && length >= 256)
        {
            const bytes = buf.subarray(offset, offset + length);

            check(crc32(bytes) === crc, `asset ${id} crc mismatch`);
            check(sha256Hex(bytes) === sha, `asset ${id} sha256 mismatch`);
            check(readU32(bytes, 0) === VGC1_MAGIC, `asset ${id} VGC1 magic missing`);
            const vgcVerify = verifyVgc1Structure(bytes);

            if (!check(vgcVerify.ok, `asset ${id} VGC1 verify failed: ${(vgcVerify.errors || []).slice(0, 2).join('; ')}`)) break;
            if (options.decodeEmbedded)
            {
                const vgcSummary = vgcHeaderSummary(bytes);

                check(vgcSummary.sliceCount === dv.getUint32(fieldBase + 60, true), `asset ${id} sliceCount table mismatch`);
            }
        }
    }
    check(assetCursor === assetTableBytes, `assetTable trailing bytes ${assetTableBytes - assetCursor}`);

    const textureIds = [];
    const textureDetails = [];
    let texCursor = 0;
    let hasAnyAvif = false;

    for (let i = 0; i < textureCount; i++)
    {
        if (!check(texCursor + 2 <= textureTableBytes, `texture ${i} idLen out of range`)) break;
        const base = textureTableOffset + texCursor;
        const idLen = buf.readUInt16LE(base);

        texCursor += 2;
        if (!check(texCursor + idLen + 68 <= textureTableBytes, `texture ${i} entry truncated`)) break;
        const id = buf.subarray(base + 2, base + 2 + idLen).toString('utf8');
        const off = textureTableOffset + texCursor;
        const fieldBase = off + idLen;

        texCursor += idLen + 68;
        const offset = readU64(buf, fieldBase);
        const length = dv.getUint32(fieldBase + 8, true);
        const crc = dv.getUint32(fieldBase + 12, true);
        const sha = buf.subarray(fieldBase + 16, fieldBase + 48).toString('hex');

        check(/^[A-Za-z0-9_.-]+$/.test(id), `texture ${i} bad id`);
        check(!textureIds.includes(id), `duplicate texture id ${id}`);
        textureIds.push(id);
        check(offset % VWP1_ALIGNMENT === 0 && offset >= blobRegionOffset && offset + length <= buf.length, `texture ${id} range invalid`);
        const encoding = buf[fieldBase + 64];
        const semantic = buf[fieldBase + 65];
        const colorSpace = buf[fieldBase + 66];
        const tWidth = dv.getUint32(fieldBase + 48, true);
        const tHeight = dv.getUint32(fieldBase + 52, true);

        if (semantic === VTC1_SEM_ORM && encoding !== VWP1_ENC_AVIF && encoding !== VTC1_ENC_BC4X3_RGB && encoding !== VTC1_ENC_BC5_RG)
        {
            check(false, `texture ${id} ORM semantic encoding=${encoding} unsupported（仅 AVIF(4)/BC4X3_RGB(3)/BC5_RG(2)）`);
        }
        const ormCbNull = semantic === VTC1_SEM_ORM && encoding === VTC1_ENC_BC5_RG;

        textureDetails.push({ id, offset, length, crc32: crc, sha256: sha, encoding, semantic, colorSpace, width: tWidth, height: tHeight, ormCbNull });
        if (encoding === VWP1_ENC_AVIF)
        {
            hasAnyAvif = true;
            const bytes = buf.subarray(offset, offset + length);

            check(crc32(bytes) === crc, `texture ${id} crc mismatch`);
            check(sha256Hex(bytes) === sha, `texture ${id} sha256 mismatch`);
            try
            {
                const info = parseAvifContainer(bytes);

                check(info.width === tWidth && info.height === tHeight, `texture ${id} AVIF ispe 尺寸与表不一致：${info.width}x${info.height} vs ${tWidth}x${tHeight}`);
            }
            catch (err)
            {
                check(false, `texture ${id} AVIF 容器非法：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        else if (offset + length <= buf.length)
        {
            const bytes = buf.subarray(offset, offset + length);

            check(vtc1Crc32(bytes) === crc, `texture ${id} crc mismatch`);
            check(sha256Hex(bytes) === sha, `texture ${id} sha256 mismatch`);
            check(bytes.length >= 64 && readU32(bytes, 0) === VTC1_MAGIC, `texture ${id} VTC1 magic missing`);
            if (options.decodeEmbedded)
            {
                const res = verifyVtc1StructureSafe(bytes);

                check(res.ok, `texture ${id} VTC1 decode failed: ${res.error || ''}`);
            }
        }
    }
    check(texCursor === textureTableBytes, `textureTable trailing bytes ${textureTableBytes - texCursor}`);

    // 材质/实例表：解析校验
    let matCursor = 0;
    const materialIds = [];
    const materialMetallics = [];
    const materialRefs = [];

    for (let i = 0; i < materialCount; i++)
    {
        if (!check(matCursor + 2 <= materialTableBytes, `material ${i} truncated`)) break;
        const base = materialTableOffset + matCursor;
        const idLen = buf.readUInt16LE(base);

        if (!check(matCursor + 2 + idLen + 40 <= materialTableBytes, `material ${i} truncated entry`)) break;
        const id = buf.subarray(base + 2, base + 2 + idLen).toString('utf8');

        check(/^[A-Za-z0-9_.-]+$/.test(id), `material ${i} bad id`);
        materialIds.push(id);
        const o = matCursor + 2 + idLen;

        const refs = [];

        for (let k = 0; k < 4; k++)
        {
            const idx = buf.readUInt16LE(base + 2 + idLen + k * 2);

            refs.push(idx);
            check(idx === VWP1_NO_TEXTURE || idx < textureCount, `material ${id} texture index ${idx} out of range`);
        }
        // #212 ORM Cb-null 固定金属度：metallicFactor 必须是 0..1 有限数（二进制 MaterialTable f32）
        const metallicFactor = dv.getFloat32(materialTableOffset + o + 24, true);

        check(Number.isFinite(metallicFactor) && metallicFactor >= 0 && metallicFactor <= 1, `material ${id} metallicFactor out of range/NaN: ${metallicFactor}`);
        materialMetallics.push(metallicFactor);
        materialRefs.push(refs);
        matCursor = o + 40;
    }
    check(matCursor === materialTableBytes, `materialTable trailing bytes ${materialTableBytes - matCursor}`);

    let instCursor = 0;

    for (let i = 0; i < instanceCount; i++)
    {
        if (!check(instCursor + 2 <= instanceTableBytes, `instance ${i} truncated`)) break;
        const base = instanceTableOffset + instCursor;
        const nameLen = buf.readUInt16LE(base);

        if (!check(instCursor + 2 + nameLen + 44 <= instanceTableBytes, `instance ${i} truncated entry`)) break;
        const assetIdx = buf.readUInt16LE(base + 2 + nameLen);
        const matIdx = buf.readUInt16LE(base + 2 + nameLen + 2);

        check(assetIdx < assetCount, `instance ${i} asset index ${assetIdx} out of range`);
        check(matIdx === VWP1_NO_TEXTURE || matIdx < materialCount, `instance ${i} material index ${matIdx} out of range`);
        instCursor += 2 + nameLen + 44;
    }
    check(instCursor === instanceTableBytes, `instanceTable trailing bytes ${instanceTableBytes - instCursor}`);

    // manifest 与表计数一致
    if (manifest)
    {
        check(Array.isArray(manifest.assets) && manifest.assets.length === assetCount, 'manifest assets count mismatch');
        check(Array.isArray(manifest.textures) && manifest.textures.length === textureCount, 'manifest textures count mismatch');
        check(Array.isArray(manifest.materials) && manifest.materials.length === materialCount, 'manifest materials count mismatch');
        check(Array.isArray(manifest.instances) && manifest.instances.length === instanceCount, 'manifest instances count mismatch');
        // #1060-A：可选内嵌离线 VTCM（VTC1 mip 缓存）sidecar 校验（范围/对齐/CRC/magic）
        if (Array.isArray(manifest.textures))
        {
            for (let i = 0; i < manifest.textures.length; i++)
            {
                const mt = manifest.textures[i];
                const td = textureDetails[i];

                if (td && td.encoding === VWP1_ENC_AVIF)
                {
                    const av = mt && mt.avif;

                    check(!!av && typeof av === 'object', `manifest texture ${mt?.id ?? i} 缺少 AVIF 摘要（encoding=4 必填）`);
                    check(!(mt && mt.mipCache), `manifest texture ${mt?.id ?? i} AVIF 与 mipCache 互斥`);
                    if (av && typeof av === 'object')
                    {
                        check(av.offset === td.offset && av.length === td.length, `manifest texture ${mt?.id ?? i} avif offset/length 与二进制不一致`);
                        check(av.width === td.width && av.height === td.height, `manifest texture ${mt?.id ?? i} avif 宽高与表不一致`);
                        check((av.crc32 >>> 0) === td.crc32, `manifest texture ${mt?.id ?? i} avif crc32 不一致`);
                        check(av.sha256 === td.sha256, `manifest texture ${mt?.id ?? i} avif sha256 不一致`);
                        check(av.semantic === td.semantic && av.colorSpace === td.colorSpace, `manifest texture ${mt?.id ?? i} avif semantic/colorSpace 不一致`);
                    }
                }
                else if (mt && mt.avif !== undefined)
                {
                    check(false, `manifest texture ${mt.id ?? i} 非 AVIF 贴图不应带 avif 摘要`);
                }

                // #212 ORM Cb-null 固定金属度：manifest 摘要标记必须与二进制条目（semantic=ORM, encoding=BC5_RG）一致
                if (mt && td)
                {
                    if (td.ormCbNull) check(mt.ormCbNull === true, `manifest texture ${mt.id ?? i} 缺少/错误 ormCbNull=true（二进制为 ORM BC5_RG Cb-null）`);
                    else check(mt.ormCbNull === undefined || mt.ormCbNull === false, `manifest texture ${mt.id ?? i} ormCbNull 与二进制条目不一致`);
                }
                const mc = mt && mt.mipCache;

                if (!mc) continue;
                const label = `texture ${mt.id ?? i} mipCache`;

                if (!check(Number.isInteger(mc.offset) && Number.isInteger(mc.length) && mc.length >= 40, `${label} invalid offset/length`)) continue;
                check(mc.offset >= blobRegionOffset && mc.offset % VWP1_ALIGNMENT === 0, `${label} offset ${mc.offset} unaligned/outside blob`);
                check(mc.offset + mc.length <= fileBytes, `${label} range ${mc.offset}+${mc.length} > fileBytes ${fileBytes}`);
                if (mc.offset + mc.length <= buf.length)
                {
                    const cb = buf.subarray(mc.offset, mc.offset + mc.length);

                    check(crc32(cb) === (mc.crc32 >>> 0), `${label} crc mismatch`);
                    check(readU32(cb, 0) === VWP1_VTCM_MAGIC, `${label} missing VTCM magic`);
                }
            }
        }
        check(dv.getUint16(6, true) === (hasAnyAvif ? 1 : 0), `header minor (${dv.getUint16(6, true)}) 与 AVIF 条目存在性（${hasAnyAvif}）不一致`);
        // #212：manifest 材质引用/metallicFactor 与二进制 MaterialTable 一致；ORM Cb-null 材质必须带 scalar 0..1
        if (Array.isArray(manifest.materials))
        {
            for (let i = 0; i < manifest.materials.length; i++)
            {
                const mm = manifest.materials[i];
                const binMetallic = materialMetallics[i];
                const refs = materialRefs[i] || [];
                const ormIdx = refs[2];
                const od = ormIdx !== undefined && ormIdx !== VWP1_NO_TEXTURE ? textureDetails[ormIdx] : null;

                if (!mm) continue;
                // manifest 材质贴图引用为数值索引（与二进制 MaterialTable 一致；避免用字符串 key 查数值索引导致校验失效）
                const refFields = ['baseColorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture'];

                for (let k = 0; k < 4; k++)
                {
                    const expected = refs[k] ?? VWP1_NO_TEXTURE;
                    const actual = mm[refFields[k]];

                    check(actual === expected, `manifest material ${mm.id ?? i} ${refFields[k]}=${actual} 与 MaterialTable=${expected} 不一致`);
                }
                if (typeof mm.metallicFactor === 'number')
                {
                    check(Number.isFinite(mm.metallicFactor) && mm.metallicFactor >= 0 && mm.metallicFactor <= 1, `manifest material ${mm.id ?? i} metallicFactor 非法`);
                    if (typeof binMetallic === 'number') check(Math.abs(mm.metallicFactor - binMetallic) <= 1e-6, `manifest material ${mm.id ?? i} metallicFactor 与 MaterialTable 不一致`);
                }
                else
                {
                    check(false, `manifest material ${mm.id ?? i} 缺少 metallicFactor`);
                }
                if (od && od.ormCbNull)
                {
                    check(Number.isFinite(binMetallic) && binMetallic >= 0 && binMetallic <= 1, `material ${mm.id ?? i} ORM Cb-null 固定金属度 scalar 非法：${binMetallic}`);
                    check(typeof mm.metallicFactor === 'number', `manifest material ${mm.id ?? i} ORM Cb-null 固定金属度缺少 metallicFactor`);
                }
            }
        }
    }

    if (errors.length === 0)
    {
        return {
            ok: true,
            errors: [],
            summary: { bytes: buf.length, assetCount, textureCount, materialCount, instanceCount, assetIds, textureIds, worldId: manifest.worldId },
            manifest,
        };
    }

    return { ok: false, errors };
}

export default { buildVwp1, verifyVwp1Structure };
