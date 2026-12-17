/**
 * #1062 Phase C 项目资产/场景光照/资源浏览器/批量导入边缘补充：
 * - 引用映射与描述回退、assetId 扫描（meta 损坏/描述非法/原始资产 .meta 命中/异常）；
 * - 缩略图读取/占位、.vgc 导入元数据、批量导入未知文件名与非 Error 异常；
 * - listProject 仅 readdir FS、坏描述/坏原始文件/已描述跳过/列目录异常；
 * - 场景光照：未注册场景/未挂载 Scene/禁用方向光/缺省颜色强度环境色/零方向与非法矩阵容错；
 * - 浏览器缩略图映射缺省 name/assetId 分支。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { logicOrThrow, type DirectionalLight, type Object3D, type Scene } from 'feng3d';
import { createVirtualMeshAsset, type VirtualMeshAsset } from '@feng3d/virtual-mesh';
import {
    VIRTUAL_MESH_PROJECT_DIR,
    createVirtualMeshThumbnailDataUrl,
    importVirtualMeshToProject,
    listProjectVirtualMeshAssets,
    loadVirtualMeshThumbnailDataUrl,
    parseVirtualMeshImportMetadata,
    resolveVirtualMeshAssetId,
    resolveVirtualMeshAssetReference,
    resolveVirtualMeshReferenceSync,
    resolveVirtualMeshRuntimeReference,
    type VirtualMeshProjectFS,
} from '../src/assets/virtualMeshProject';
import { importVirtualMeshFilesToProject } from '../src/ui/assets/virtualMeshImport';
import {
    createVirtualMeshBrowserThumbnailMap,
    resolveVirtualMeshFileThumbnail,
} from '../src/vue-app/views/virtualMeshBrowser';
import {
    extractVirtualMeshSceneLighting,
    transformLightDirectionToLocal,
} from '../src/feng3d/virtualMeshSceneLighting';
import { mat4Identity } from 'feng3d';
import { encodeVgc1 } from '../../../tools/vgm-offline/vgc-codec.mjs';

class EdgeFS implements VirtualMeshProjectFS
{
    readonly files = new Map<string, string | Uint8Array>();
    failReaddir = false;
    failList = false;
    failRead = new Set<string>();
    forceMissingDir = false;

    private entries(): string[]
    {
        const out = new Set<string>();

        for (const path of this.files.keys())
        {
            const parts = path.split('/');

            for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join('/'));
        }

        return [...out];
    }

    async exists(path: string): Promise<boolean>
    {
        if (this.forceMissingDir && path === VIRTUAL_MESH_PROJECT_DIR) return false;

        return this.files.has(path) || this.entries().includes(path);
    }

    async isDirectory(path: string): Promise<boolean>
    {
        return this.entries().includes(path) && !this.files.has(path);
    }

    async readdirWithTypes(path: string): Promise<{ name: string; directory: boolean }[]>
    {
        if (this.failList) throw new Error('readdirWithTypes boom');
        const prefix = `${path}/`;

        return this.entries()
            .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
            .map((p) => ({ name: p.slice(prefix.length), directory: !this.files.has(p) }));
    }

    async readdir(path: string): Promise<string[]>
    {
        if (this.failReaddir) throw new Error('readdir boom');

        return (await this.readdirWithTypes(path)).map((e) => e.name);
    }

    async readString(path: string): Promise<string>
    {
        if (this.failRead.has(path)) throw new Error(`read fail: ${path}`);
        const value = this.files.get(path);

        if (typeof value !== 'string') throw new Error(`no text: ${path}`);

        return value;
    }

    async readArrayBuffer(path: string): Promise<ArrayBuffer>
    {
        if (this.failRead.has(path)) throw new Error(`read fail: ${path}`);
        const value = this.files.get(path);

        if (!(value instanceof Uint8Array)) throw new Error(`no binary: ${path}`);
        const copy = new Uint8Array(value.byteLength);

        copy.set(value);

        return copy.buffer;
    }

    async writeString(path: string, content: string): Promise<void>
    {
        this.files.set(path, content);
    }

    async writeArrayBuffer(path: string, content: ArrayBuffer): Promise<void>
    {
        this.files.set(path, new Uint8Array(content.slice(0)));
    }
}

const cubeBytes = (() =>
{
    const raw = readFileSync(new URL('../../virtual-mesh/test/fixtures/cube.vgm', import.meta.url));

    return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
})();

const cubeVgcBytes = (() => encodeVgc1(readFileSync(new URL('../../virtual-mesh/test/fixtures/cube.vgm', import.meta.url)), { pagesPerSlice: 1 }).buffer as unknown as Uint8Array)();

describe('项目资产 Phase C 边缘：引用映射/assetId 扫描/缩略图/列表/批量导入', () =>
{
    it('纯映射与运行时引用解析：描述文件/无效描述/外部 URL/空引用', async () =>
    {
        expect(resolveVirtualMeshReferenceSync('')).toBeNull();
        expect(resolveVirtualMeshReferenceSync('   ')).toBeNull();
        expect(resolveVirtualMeshReferenceSync('https://example.com/a.vgm')).toBe('https://example.com/a.vgm');
        expect(resolveVirtualMeshReferenceSync('data:application/octet-stream,abc')).toBe('data:application/octet-stream,abc');
        expect(resolveVirtualMeshReferenceSync('/virtual-mesh/x.vgm')).toBe('virtual-mesh/x.vgm');
        expect(resolveVirtualMeshReferenceSync('Assets/virtual-mesh/a.vgm')).toBe('virtual-mesh/a.vgm');
        expect(resolveVirtualMeshReferenceSync('./a.vgm', 'Assets/scenes')).toBeNull();
        expect(resolveVirtualMeshReferenceSync('a.vgm', 'Assets/virtual-mesh')).toBe('virtual-mesh/a.vgm');
        expect(resolveVirtualMeshReferenceSync('\\Assets\\virtual-mesh\\b.vgm')).toBe('virtual-mesh/b.vgm');

        const fs = new EdgeFS();
        const deps = { fs, hostAvailable: true };
        const good = createVirtualMeshAsset({ assetUrl: 'Assets/virtual-mesh/a.vgm' });
        const bad = { __type__: 'VirtualMeshAsset', assetUrl: '' };

        fs.files.set('Assets/virtual-mesh/good.virtualmesh.json', JSON.stringify(good));
        fs.files.set('Assets/virtual-mesh/bad.virtualmesh.json', '{bad json');
        fs.files.set('Assets/virtual-mesh/invalid.virtualmesh.json', JSON.stringify(bad));
        expect(await resolveVirtualMeshRuntimeReference('', undefined, deps)).toBe('');
        expect(await resolveVirtualMeshRuntimeReference('https://example.com/a.vgm', undefined, deps)).toBe('https://example.com/a.vgm');
        await expect(resolveVirtualMeshRuntimeReference('assetId:', undefined, { fs, hostAvailable: false })).rejects.toThrow(/资产编号未找到：/);
        expect(await resolveVirtualMeshRuntimeReference('Assets/virtual-mesh/good.virtualmesh.json', undefined, deps)).toBe('virtual-mesh/a.vgm');
        expect(await resolveVirtualMeshRuntimeReference('./good.virtualmesh.json', 'Assets/virtual-mesh', deps)).toBe('virtual-mesh/a.vgm');
        // 坏描述 / 非法描述 / 缺失描述 → 回退页面相对解析（不抛错）
        expect(await resolveVirtualMeshRuntimeReference('Assets/virtual-mesh/bad.virtualmesh.json', undefined, deps)).toContain('bad.virtualmesh.json');
        expect(await resolveVirtualMeshRuntimeReference('Assets/virtual-mesh/invalid.virtualmesh.json', undefined, deps)).toContain('invalid.virtualmesh.json');
        expect(await resolveVirtualMeshRuntimeReference('Assets/virtual-mesh/missing.virtualmesh.json', undefined, deps)).toContain('missing.virtualmesh.json');
        expect(await resolveVirtualMeshRuntimeReference('Assets/virtual-mesh/good.virtualmesh.json', undefined, { fs, hostAvailable: false })).toContain('good.virtualmesh.json');
    });

    it('assetId 解析：注入解析器抛错/非法/补 id；宿主扫描 meta 损坏/描述损坏/非法/原始资产命中/异常', async () =>
    {
        const fs = new EdgeFS();

        fs.files.set('Assets/virtual-mesh/good.virtualmesh.json', JSON.stringify(createVirtualMeshAsset({ assetUrl: 'Assets/virtual-mesh/a.vgm' })));
        // 注入解析器抛错 + 宿主不可用 → null
        expect(await resolveVirtualMeshAssetId('id-x', {
            fs,
            hostAvailable: false,
            resolveAssetById: async () =>
            {
                throw new Error('resolver boom');
            },
        })).toBeNull();
        // 注入解析器返回非法描述 → 继续扫描返回 null
        expect(await resolveVirtualMeshAssetId('id-x', {
            fs,
            hostAvailable: false,
            resolveAssetById: async () => ({ __type__: 'VirtualMeshAsset', assetUrl: '' }) as VirtualMeshAsset,
        })).toBeNull();
        // 注入解析器返回合法描述但缺 assetId → 补全为查询 id
        const fromResolver = await resolveVirtualMeshAssetId('id-y', {
            fs,
            hostAvailable: false,
            resolveAssetById: async () => createVirtualMeshAsset({ assetUrl: 'virtual-mesh/y.vgm' }),
        });

        expect(fromResolver?.assetId).toBe('id-y');
        // 目录不存在 / 列目录异常 → null
        expect(await resolveVirtualMeshAssetId('id-z', { fs, hostAvailable: true })).toBeNull();
        const failingList: VirtualMeshProjectFS = {
            exists: async () => true,
            readdirWithTypes: async () =>
            {
                throw new Error('list boom');
            },
            readString: async () => '',
            readArrayBuffer: async () => new ArrayBuffer(0),
            writeString: async () => undefined,
            writeArrayBuffer: async () => undefined,
        };

        expect(await resolveVirtualMeshAssetId('id-z', { fs: failingList, hostAvailable: true })).toBeNull();
        // 宿主扫描：meta 损坏 + 描述内 assetId 命中；坏描述/非法描述/读取异常跳过
        const valid = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/found.vgm',
            format: 'vgm',
            assetId: 'embedded-id',
            name: 'found',
        });

        fs.files.set('Assets/virtual-mesh/found.virtualmesh.json', JSON.stringify(valid));
        fs.files.set('Assets/virtual-mesh/found.virtualmesh.json.meta', '{not-meta');
        fs.files.set('Assets/virtual-mesh/broken.virtualmesh.json', '{broken');
        fs.files.set('Assets/virtual-mesh/broken.virtualmesh.json.meta', JSON.stringify({ guid: 'some-id' }));
        fs.files.set('Assets/virtual-mesh/invalid.virtualmesh.json', JSON.stringify({ __type__: 'VirtualMeshAsset', assetUrl: '', assetId: 'embedded-id' }));
        fs.files.set('Assets/virtual-mesh/throw.virtualmesh.json', JSON.stringify(valid));
        fs.failRead.add('Assets/virtual-mesh/throw.virtualmesh.json.meta');
        const found = await resolveVirtualMeshAssetId('embedded-id', { fs, hostAvailable: true });

        expect(found?.assetUrl).toBe('virtual-mesh/found.vgm');
        expect(found?.assetId).toBe('embedded-id');
        // 原始资产 .vgm 使用 .meta.guid 命中 → 读取字节解析元数据
        fs.files.set('Assets/virtual-mesh/raw.vgm', new Uint8Array(cubeBytes));
        fs.files.set('Assets/virtual-mesh/raw.vgm.meta', JSON.stringify({ guid: 'raw-guid' }));
        fs.files.set('Assets/virtual-mesh/raw2.vgm', new Uint8Array(cubeBytes));
        fs.files.set('Assets/virtual-mesh/raw2.vgm.meta', JSON.stringify({ guid: 'raw2-guid' }));
        fs.failRead.add('Assets/virtual-mesh/raw2.vgm');
        const raw = await resolveVirtualMeshAssetId('raw-guid', { fs, hostAvailable: true });

        expect(raw).toBeTruthy();
        expect(raw?.assetUrl).toBe('virtual-mesh/raw.vgm');
        expect(raw?.format).toBe('vgm');
        expect(raw?.assetId).toBe('raw-guid');
        expect(raw?.sourceBytes).toBe(cubeBytes.byteLength);
        // 原始资产读取异常 → catch 跳过返回 null
        expect(await resolveVirtualMeshAssetId('raw2-guid', { fs, hostAvailable: true })).toBeNull();
        // .meta 无 guid/空 guid → null；读取失败 → null
        fs.files.set('Assets/virtual-mesh/noguide.vgm', new Uint8Array(cubeBytes));
        fs.files.set('Assets/virtual-mesh/noguide.vgm.meta', JSON.stringify({ guid: '  ' }));

        expect(await resolveVirtualMeshAssetId('   ', { fs, hostAvailable: true })).toBeNull();
        expect(await resolveVirtualMeshAssetId('missing-id', { fs, hostAvailable: true })).toBeNull();
        // 注入解析器返回带 assetId 的合法资产直接命中
        const withId = await resolveVirtualMeshAssetId('given-id', {
            fs,
            hostAvailable: false,
            resolveAssetById: async () => createVirtualMeshAsset({ assetUrl: 'virtual-mesh/given.vgm', assetId: 'given-id' }),
        });

        expect(withId?.assetId).toBe('given-id');
        // resolveVirtualMeshAssetReference：assetId 命中、缺失回退、两者皆无、普通 URL 描述/外部
        const hit = await resolveVirtualMeshAssetReference(createVirtualMeshAsset({ assetId: 'embedded-id' }), undefined, { fs, hostAvailable: true });

        expect(hit.resolvedVia).toBe('assetId');
        expect(hit.runtimeUrl).toBe('virtual-mesh/found.vgm');
        expect(hit.warning).toBeNull();
        const fallback = await resolveVirtualMeshAssetReference(createVirtualMeshAsset({ assetId: 'missing-id', assetUrl: 'Assets/virtual-mesh/x.vgm' }), undefined, { fs, hostAvailable: true });

        expect(fallback.fallbackToUrl).toBe(true);
        expect(fallback.warning).toContain('未找到');
        const missing = await resolveVirtualMeshAssetReference(createVirtualMeshAsset({ assetId: 'missing-id' }), undefined, { fs, hostAvailable: true });

        expect(missing.resolvedVia).toBe('missing');
        expect(missing.runtimeUrl).toBe('');
        const emptyRef = await resolveVirtualMeshAssetReference(createVirtualMeshAsset({}), undefined, { fs, hostAvailable: true });

        expect(emptyRef.resolvedVia).toBe('missing');
        expect(emptyRef.warning).toContain('资产引用为空');
        const external = await resolveVirtualMeshAssetReference(createVirtualMeshAsset({ assetUrl: 'https://example.com/a.vgm' }), undefined, { fs, hostAvailable: true });

        expect(external.resolvedVia).toBe('url');
        const descriptorRef = await resolveVirtualMeshAssetReference(createVirtualMeshAsset({ assetUrl: 'Assets/virtual-mesh/good.virtualmesh.json' }), undefined, { fs, hostAvailable: true });

        expect(descriptorRef.resolvedVia).toBe('descriptor');
        expect(descriptorRef.runtimeUrl).toBe('virtual-mesh/a.vgm');
        const pathRef = await resolveVirtualMeshAssetReference(createVirtualMeshAsset({ assetUrl: 'virtual-mesh/plain.vgm' }), undefined, { fs, hostAvailable: true });

        expect(pathRef.resolvedVia).toBe('path');
        expect(pathRef.runtimeUrl).toBe('virtual-mesh/plain.vgm');
    });

    it('缩略图 data URL/svg 内容/缺失/读取失败/无宿主、.vgc 元数据、列表 FS 回退与跳过规则、批量导入错误', async () =>
    {
        const fs = new EdgeFS();
        const deps = { fs, hostAvailable: true };
        // 缩略图：data URL 原样
        const dataAsset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/a.vgm', thumbnail: 'data:image/svg+xml,abc' });

        expect(await loadVirtualMeshThumbnailDataUrl(dataAsset, 'Assets/virtual-mesh/a.virtualmesh.json', deps)).toBe('data:image/svg+xml,abc');
        // svg 文件读取为 data URL
        fs.files.set('Assets/virtual-mesh/thumb.svg', '<svg><rect/></svg>');
        const svgAsset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/a.vgm', thumbnail: 'thumb.svg' });

        expect(await loadVirtualMeshThumbnailDataUrl(svgAsset, 'Assets/virtual-mesh/a.virtualmesh.json', deps)).toContain('data:image/svg+xml');
        // 非 svg 内容与非法扩展 → 占位图
        fs.files.set('Assets/virtual-mesh/thumb.png', 'not svg');
        const pngAsset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/a.vgm', thumbnail: 'thumb.png' });

        expect(await loadVirtualMeshThumbnailDataUrl(pngAsset, 'Assets/virtual-mesh/a.virtualmesh.json', deps)).toBe(createVirtualMeshThumbnailDataUrl(pngAsset));
        // 读取失败 / 无宿主 / 无描述路径 / 无缩略图 → 占位图
        fs.failRead.add('Assets/virtual-mesh/thumb.svg');
        expect(await loadVirtualMeshThumbnailDataUrl(svgAsset, 'Assets/virtual-mesh/a.virtualmesh.json', deps)).toBe(createVirtualMeshThumbnailDataUrl(svgAsset));
        expect(await loadVirtualMeshThumbnailDataUrl(svgAsset, 'Assets/virtual-mesh/a.virtualmesh.json', { fs, hostAvailable: false })).toBe(createVirtualMeshThumbnailDataUrl(svgAsset));
        expect(await loadVirtualMeshThumbnailDataUrl(svgAsset, undefined, deps)).toBe(createVirtualMeshThumbnailDataUrl(svgAsset));
        // .vgm/.vgc 导入元数据与非支持扩展/过小文件
        const vgmMeta = parseVirtualMeshImportMetadata(cubeBytes, 'cube.vgm');

        expect(vgmMeta.sourceBytes).toBe(cubeBytes.byteLength);
        expect(vgmMeta.sourceTriangles).toBeGreaterThan(0);
        const vgcBuf = cubeVgcBytes.slice().buffer;

        const vgcMeta = parseVirtualMeshImportMetadata(vgcBuf as ArrayBuffer, 'cube.VGC');

        expect(vgcMeta.sourceBytes).toBe(cubeVgcBytes.byteLength);
        expect(vgcMeta.sourceTriangles).toBeGreaterThan(0);
        expect(() => parseVirtualMeshImportMetadata(cubeBytes, 'cube.bin')).toThrow(/仅支持/);
        expect(() => parseVirtualMeshImportMetadata(new ArrayBuffer(8), 'small.vgm')).toThrow(/过小/);
        // 无宿主导入拒绝
        await expect(importVirtualMeshToProject('cube.vgm', cubeBytes, { fs, hostAvailable: false })).rejects.toThrow(/未连接宿主项目/);
        // 批量导入：未知文件名与非 Error 抛错分支
        const batch = await importVirtualMeshFilesToProject([
            { arrayBuffer: async () =>
            {
                throw new Error('read boom');
            } } as never,
            {
                name: 'x.vgm',
                arrayBuffer: async () => Promise.reject('string boom'),
            } as never,
        ], { fs, hostAvailable: false });

        expect(batch.imported).toEqual([]);
        expect(batch.errors).toEqual([
            { fileName: '(未知文件)', message: 'read boom' },
            { fileName: 'x.vgm', message: 'string boom' },
        ]);
        // 仅 readdir/isDirectory 的 FS + listProject 跳过/兜底/排序
        const files = new Map<string, string | Uint8Array>();
        const desc = createVirtualMeshAsset({
            assetUrl: 'Assets/virtual-mesh/raw.vgm',
            format: 'vgm',
            name: 'zz-desc',
            thumbnail: 'thumb.svg',
            assetId: 'zz-id',
        });

        files.set('Assets/virtual-mesh/desc.virtualmesh.json', JSON.stringify(desc));
        files.set('Assets/virtual-mesh/desc.virtualmesh.json.meta', JSON.stringify({ guid: 'zz-id' }));
        files.set('Assets/virtual-mesh/broken.virtualmesh.json', '{broken');
        files.set('Assets/virtual-mesh/invalid.virtualmesh.json', JSON.stringify({ __type__: 'VirtualMeshAsset', assetUrl: '' }));
        files.set('Assets/virtual-mesh/thumb.svg', '<svg/>');
        files.set('Assets/virtual-mesh/raw.vgm', new Uint8Array(cubeBytes));
        files.set('Assets/virtual-mesh/extra.vgm', new Uint8Array(cubeBytes));
        files.set('Assets/virtual-mesh/bad.vgm', new Uint8Array([1, 2, 3]));
        const legacyFS: VirtualMeshProjectFS = {
            exists: async (p) => files.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`)),
            isDirectory: async (p) => !files.has(p) && [...files.keys()].some((k) => k.startsWith(`${p}/`)),
            readdir: async (p) =>
            {
                const prefix = `${p}/`;

                return [...files.keys()]
                    .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
                    .map((k) => k.slice(prefix.length));
            },
            readString: async (p) =>
            {
                const v = files.get(p);

                if (typeof v !== 'string') throw new Error(`no text: ${p}`);

                return v;
            },
            readArrayBuffer: async (p) =>
            {
                const v = files.get(p);

                if (!(v instanceof Uint8Array)) throw new Error(`no binary: ${p}`);
                const copy = new Uint8Array(v.byteLength);

                copy.set(v);

                return copy.buffer;
            },
            writeString: async (p, c) => { files.set(p, c); },
            writeArrayBuffer: async (p, c) => { files.set(p, new Uint8Array(c.slice(0))); },
        };
        const list = await listProjectVirtualMeshAssets({ fs: legacyFS, hostAvailable: true });

        expect(list.map((e) => e.asset.name)).toEqual(['extra.vgm', 'zz-desc']);
        expect(list.find((e) => e.asset.name === 'zz-desc')?.thumbnailDataUrl).toContain('data:image/svg+xml');
        expect(list.find((e) => e.asset.name === 'zz-desc')?.assetId).toBe('zz-id');
        // listProject 无宿主 / 目录不存在 / 列目录异常
        expect(await listProjectVirtualMeshAssets({ fs: legacyFS, hostAvailable: false })).toEqual([]);
        expect(await listProjectVirtualMeshAssets({ fs, hostAvailable: true })).toEqual([]);
        expect(await listProjectVirtualMeshAssets({ fs: failingListFS(), hostAvailable: true })).toEqual([]);
        // 浏览器缩略图映射：缺省 name/assetId 分支与未命中占位
        const entry = {
            descriptorPath: 'Assets/virtual-mesh/noname.virtualmesh.json',
            asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/noname.vgm' }),
            runtimeUrl: 'virtual-mesh/noname.vgm',
            thumbnailDataUrl: 'data:image/svg+xml,x',
            source: 'raw' as const,
        };
        const map = createVirtualMeshBrowserThumbnailMap([entry]);

        expect(map['Assets/virtual-mesh/noname.virtualmesh.json']).toBe('data:image/svg+xml,x');
        expect(map['Assets/virtual-mesh/noname.vgm']).toBe('data:image/svg+xml,x');
        expect(resolveVirtualMeshFileThumbnail('Assets/virtual-mesh/unknown.vgm', 'unknown.vgm', undefined, {})).toContain('data:image/svg+xml');
        expect(resolveVirtualMeshFileThumbnail('Assets/scenes/a.scene.json', 'a.scene.json', undefined, {})).toBe('');
    });
});

function failingListFS(): VirtualMeshProjectFS
{
    return {
        exists: async () => true,
        readdirWithTypes: async () =>
        {
            throw new Error('list boom');
        },
        readString: async () => '',
        readArrayBuffer: async () => new ArrayBuffer(0),
        writeString: async () => undefined,
        writeArrayBuffer: async () => undefined,
    };
}

describe('场景光照 Phase C 边缘（#1062）', () =>
{
    it('未注册场景/未挂载 Scene/禁用方向光/缺省字段回退', () =>
    {
        // 未注册类型 → collect 捕获返回默认
        const unknown = extractVirtualMeshSceneLighting({ __type__: 'UnknownScene' } as never);

        expect(unknown.hasDirectionalLight).toBe(false);
        expect(unknown.lightDirectionWorld).toEqual([0, 1, 0]);
        // 未挂载 Scene 数据（entity 为空）→ 默认
        const unattached = extractVirtualMeshSceneLighting({ __type__: 'Scene' } as Scene);

        expect(unattached.hasDirectionalLight).toBe(false);
        expect(unattached.lightColor).toEqual([1, 1, 1]);
        expect(unattached.ambientColor).toEqual([1, 1, 1]);
        // 禁用方向光跳过；启用光缺省颜色/强度/阴影
        const disabledLight = { __type__: 'DirectionalLight', enabled: false, color: { r: 1, g: 0, b: 0 }, intensity: 5 } as unknown as DirectionalLight;
        const enabledLight = { __type__: 'DirectionalLight' } as unknown as DirectionalLight;
        const root: Object3D = {
            __type__: 'Object3D',
            name: 'Root',
            components: [{
                __type__: 'Scene',
                background: { __type__: 'Color4', r: 0, g: 0, b: 0, a: 1 },
            }],
            children: [
                { __type__: 'Object3D', name: 'Off', components: [disabledLight] },
                { __type__: 'Object3D', name: 'On', components: [enabledLight] },
            ],
        };

        logicOrThrow(root);
        const scene = logicOrThrow(root).getComponent<Scene>('Scene')!;
        const snap = extractVirtualMeshSceneLighting(scene);

        expect(snap.hasDirectionalLight).toBe(true);
        expect(snap.lightColor).toEqual([1, 1, 1]);
        expect(snap.lightIntensity).toBe(1);
        expect(snap.ambientColor).toEqual([1, 1, 1]);
        expect(snap.shadowsEnabled).toBe(false);
        // 只有禁用光 → 无方向光
        const onlyOff: Object3D = {
            __type__: 'Object3D',
            name: 'OnlyOff',
            components: [{ __type__: 'Scene' }],
            children: [{ __type__: 'Object3D', name: 'Off', components: [{ __type__: 'DirectionalLight', enabled: false } as unknown as DirectionalLight] }],
        };

        logicOrThrow(onlyOff);
        const offScene = logicOrThrow(onlyOff).getComponent<Scene>('Scene')!;

        expect(extractVirtualMeshSceneLighting(offScene).hasDirectionalLight).toBe(false);
        // 零方向 → 默认 [0,1,0]；非法矩阵 → 原样返回世界方向
        expect(transformLightDirectionToLocal([0, 0, 0], mat4Identity())).toEqual([0, 1, 0]);
        expect(transformLightDirectionToLocal([0.6, 0.8, 0], null as never)).toEqual([0.6, 0.8, 0]);
    });
});
