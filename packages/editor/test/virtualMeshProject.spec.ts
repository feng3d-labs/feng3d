/**
 * 项目资源导入 / 引用解析 / 缩略图（#1062 Phase B）单元测试（内存 FS，不触碰真实宿主）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
    VIRTUAL_MESH_PROJECT_DIR,
    createVirtualMeshThumbnailSvg,
    importVirtualMeshToProject,
    listProjectVirtualMeshAssets,
    loadVirtualMeshThumbnailDataUrl,
    parseVirtualMeshImportMetadata,
    projectPathToVirtualMeshRuntimeUrl,
    resolveVirtualMeshReferenceSync,
    resolveVirtualMeshRuntimeReference,
    sanitizeVirtualMeshImportName,
    svgToDataUrl,
    type VirtualMeshProjectFS,
} from '../src/assets/virtualMeshProject';
import { createVirtualMeshAsset } from '@feng3d/virtual-mesh';

class MemoryFS implements VirtualMeshProjectFS
{
    readonly files = new Map<string, string | Uint8Array>();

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
        return this.entries().includes(path.replace(/\/+$/, ''));
    }

    async isDirectory(path: string): Promise<boolean>
    {
        const prefix = path.replace(/\/+$/, '') + '/';

        return this.entries().some((entry) => entry.startsWith(prefix));
    }

    async readdirWithTypes(path: string): Promise<{ name: string; directory: boolean }[]>
    {
        const prefix = path.replace(/\/+$/, '') + '/';
        const children = new Map<string, boolean>();

        for (const entry of this.entries())
        {
            if (!entry.startsWith(prefix)) continue;
            const rest = entry.slice(prefix.length);
            const slash = rest.indexOf('/');

            if (slash < 0) children.set(rest, false);
            else children.set(rest.slice(0, slash), true);
        }

        return [...children].map(([name, directory]) => ({ name, directory }));
    }

    async readString(path: string): Promise<string>
    {
        const value = this.files.get(path);

        if (typeof value !== 'string') throw new Error(`不是文本文件：${path}`);

        return value;
    }

    async readArrayBuffer(path: string): Promise<ArrayBuffer>
    {
        const value = this.files.get(path);

        if (typeof value === 'string') throw new Error(`不是二进制文件：${path}`);
        if (!value) throw new Error(`文件不存在：${path}`);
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
        const copy = new Uint8Array(content.byteLength);

        copy.set(new Uint8Array(content));
        this.files.set(path, copy);
    }
}

const cubeBytes = (() =>
{
    const raw = readFileSync(new URL('../../virtual-mesh/test/fixtures/cube.vgm', import.meta.url));

    return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
})();

describe('虚拟几何项目资源导入/引用解析/缩略图（#1062 Phase B）', () =>
{
    it('路径与引用映射：项目路径/相对路径/外部 URL', () =>
    {
        expect(projectPathToVirtualMeshRuntimeUrl('Assets/virtual-mesh/hero.vgm')).toBe('virtual-mesh/hero.vgm');
        expect(projectPathToVirtualMeshRuntimeUrl('Assets/virtual-mesh/sub/hero.vgc')).toBe('virtual-mesh/sub/hero.vgc');
        expect(projectPathToVirtualMeshRuntimeUrl('scenes/default.scene.json')).toBeNull();

        expect(resolveVirtualMeshReferenceSync('virtual-mesh/hero.vgm')).toBe('virtual-mesh/hero.vgm');
        expect(resolveVirtualMeshReferenceSync('virtual-mesh/../virtual-mesh/hero.vgm')).toBe('virtual-mesh/hero.vgm');
        expect(resolveVirtualMeshReferenceSync('Assets/virtual-mesh/hero.vgm')).toBe('virtual-mesh/hero.vgm');
        expect(resolveVirtualMeshReferenceSync('../Assets/virtual-mesh/hero.vgc', 'scenes')).toBe('virtual-mesh/hero.vgc');
        expect(resolveVirtualMeshReferenceSync('hero.vgm', 'Assets/virtual-mesh')).toBe('virtual-mesh/hero.vgm');
        expect(resolveVirtualMeshReferenceSync('blob:http://localhost/abc')).toBe('blob:http://localhost/abc');
        expect(resolveVirtualMeshReferenceSync('https://example.com/a.vgm')).toBe('https://example.com/a.vgm');
        expect(resolveVirtualMeshReferenceSync('')).toBeNull();
        expect(resolveVirtualMeshReferenceSync('Assets/other/texture.png')).toBeNull();
    });

    it('文件名清洗：合法/非法名称与扩展名', () =>
    {
        expect(sanitizeVirtualMeshImportName('My Model.vgm')).toEqual({ baseName: 'My_Model', ext: '.vgm' });
        expect(sanitizeVirtualMeshImportName('dir/sub/a.vgc')).toEqual({ baseName: 'a', ext: '.vgc' });
        expect(() => sanitizeVirtualMeshImportName('a.obj')).toThrow('仅支持');
        expect(() => sanitizeVirtualMeshImportName('..vgm')).toThrow('非法资产名');
        expect(() => sanitizeVirtualMeshImportName('.vgm')).toThrow('非法资产名');
        expect(sanitizeVirtualMeshImportName('@@.vgm')).toEqual({ baseName: '__', ext: '.vgm' });
    });

    it('头元数据解析：.vgm 成功；非法输入/过小/坏 magic 抛出', () =>
    {
        const metadata = parseVirtualMeshImportMetadata(cubeBytes, 'cube.vgm');

        expect(metadata.sourceBytes).toBe(cubeBytes.byteLength);
        expect(metadata.sourceTriangles).toBeGreaterThan(0);
        expect(metadata.totalClusters).toBeGreaterThan(0);
        expect(metadata.totalPages).toBeGreaterThan(0);
        expect(metadata.maxLodLevel).toBeGreaterThanOrEqual(0);
        expect(Number.isInteger(metadata.totalGroups)).toBe(true);

        expect(() => parseVirtualMeshImportMetadata(cubeBytes, 'cube.obj')).toThrow('仅支持');
        expect(() => parseVirtualMeshImportMetadata(new ArrayBuffer(8), 'small.vgm')).toThrow('过小');
        const bad = new Uint8Array(cubeBytes).slice();
        bad[0] = 0;

        expect(() => parseVirtualMeshImportMetadata(bad.buffer, 'bad.vgm')).toThrow('magic');
    });

    it('导入到项目：写入资产/描述/确定性缩略图（同输入同输出）并可列出', async () =>
    {
        const fs = new MemoryFS();

        const first = await importVirtualMeshToProject('cube.vgm', cubeBytes, { fs, hostAvailable: true });

        expect(first.descriptorPath).toBe(`${VIRTUAL_MESH_PROJECT_DIR}/cube.virtualmesh.json`);
        expect(first.assetPath).toBe(`${VIRTUAL_MESH_PROJECT_DIR}/cube.vgm`);
        expect(first.thumbnailPath).toBe(`${VIRTUAL_MESH_PROJECT_DIR}/cube.virtualmesh.thumb.svg`);
        expect(first.runtimeUrl).toBe('virtual-mesh/cube.vgm');
        expect(first.asset).toMatchObject({
            __type__: 'VirtualMeshAsset',
            assetUrl: 'virtual-mesh/cube.vgm',
            format: 'vgm',
            name: 'cube.vgm',
            sourceBytes: cubeBytes.byteLength,
            thumbnail: 'cube.virtualmesh.thumb.svg',
        });
        expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(fs.files.has(first.assetPath)).toBe(true);
        expect(fs.files.has(first.thumbnailPath)).toBe(true);
        expect(JSON.parse(await fs.readString(first.descriptorPath))).toEqual(first.asset);
        expect(first.thumbnailDataUrl.startsWith('data:image/svg+xml')).toBe(true);
        expect(first.thumbnailDataUrl).toBe(svgToDataUrl(createVirtualMeshThumbnailSvg(first.asset)));

        // 同一输入再次导入：确定性（缩略图与描述一致）
        const second = await importVirtualMeshToProject('cube.vgm', cubeBytes, { fs, hostAvailable: true });

        expect(second.thumbnailDataUrl).toBe(first.thumbnailDataUrl);
        expect(second.sha256).toBe(first.sha256);
        expect(second.asset).toEqual(first.asset);

        // 列表：描述条目 + 缩略图 data URL
        const list = await listProjectVirtualMeshAssets({ fs, hostAvailable: true });

        expect(list.length).toBe(1);
        expect(list[0]).toMatchObject({
            descriptorPath: first.descriptorPath,
            runtimeUrl: 'virtual-mesh/cube.vgm',
            source: 'descriptor',
        });
        expect(list[0].thumbnailDataUrl.startsWith('data:image/svg+xml')).toBe(true);
    });

    it('导入失败分支：无宿主/坏资产；列表忽略损坏描述并列出未建描述的原始资产', async () =>
    {
        const fs = new MemoryFS();

        await expect(importVirtualMeshToProject('cube.vgm', cubeBytes, { fs, hostAvailable: false }))
            .rejects.toThrow('未连接宿主项目');
        await expect(importVirtualMeshToProject('cube.obj', cubeBytes, { fs, hostAvailable: true }))
            .rejects.toThrow('仅支持');
        const bad = new Uint8Array(cubeBytes).slice();

        bad[0] = 0;
        await expect(importVirtualMeshToProject('bad.vgm', bad.buffer, { fs, hostAvailable: true }))
            .rejects.toThrow('magic');

        expect(await listProjectVirtualMeshAssets({ fs, hostAvailable: false })).toEqual([]);
        expect(await listProjectVirtualMeshAssets({ fs, hostAvailable: true })).toEqual([]);

        // 原始文件 + 损坏描述
        await fs.writeArrayBuffer(`${VIRTUAL_MESH_PROJECT_DIR}/raw.vgm`, cubeBytes);
        await fs.writeString(`${VIRTUAL_MESH_PROJECT_DIR}/broken.virtualmesh.json`, '{bad json');
        await fs.writeString(`${VIRTUAL_MESH_PROJECT_DIR}/invalid.virtualmesh.json`, JSON.stringify({ __type__: 'VirtualMeshAsset', assetUrl: '' }));
        await fs.writeString(`${VIRTUAL_MESH_PROJECT_DIR}/notes.txt`, 'ignored');
        const list = await listProjectVirtualMeshAssets({ fs, hostAvailable: true });

        expect(list.length).toBe(1);
        expect(list[0]).toMatchObject({
            descriptorPath: `${VIRTUAL_MESH_PROJECT_DIR}/raw.vgm`,
            runtimeUrl: 'virtual-mesh/raw.vgm',
            source: 'raw',
        });
        expect(list[0].asset.sourceTriangles).toBeGreaterThan(0);
    });

    it('引用解析：外部 URL 原样、描述文件解析、缺失描述回退页面相对', async () =>
    {
        const fs = new MemoryFS();
        const deps = { fs, hostAvailable: true };
        const asset = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/hero.vgc',
            format: 'vgc',
            name: 'hero',
        });

        await fs.writeString(`${VIRTUAL_MESH_PROJECT_DIR}/hero.virtualmesh.json`, JSON.stringify(asset));

        expect(await resolveVirtualMeshRuntimeReference('blob:abc', undefined, deps)).toBe('blob:abc');
        expect(await resolveVirtualMeshRuntimeReference('https://x/y.vgm', undefined, deps)).toBe('https://x/y.vgm');
        expect(await resolveVirtualMeshRuntimeReference('', undefined, deps)).toBe('');
        expect(await resolveVirtualMeshRuntimeReference('Assets/virtual-mesh/hero.vgc', undefined, deps)).toBe('virtual-mesh/hero.vgc');
        expect(await resolveVirtualMeshRuntimeReference('../Assets/virtual-mesh/hero.vgc', 'scenes', deps)).toBe('virtual-mesh/hero.vgc');
        expect(await resolveVirtualMeshRuntimeReference('hero.virtualmesh.json', VIRTUAL_MESH_PROJECT_DIR, deps)).toBe('virtual-mesh/hero.vgc');
        expect(await resolveVirtualMeshRuntimeReference('Assets/virtual-mesh/hero.virtualmesh.json', undefined, deps)).toBe('virtual-mesh/hero.vgc');
        // 描述不存在 → 正常同步映射仍在
        expect(await resolveVirtualMeshRuntimeReference('Assets/virtual-mesh/missing.vgm', undefined, deps)).toBe('virtual-mesh/missing.vgm');
        // 非映射路径回退页面相对解析（页面地址由调用方提供）
        expect(await resolveVirtualMeshRuntimeReference('custom/x.vgm', undefined, { fs, hostAvailable: false })).toContain('custom/x.vgm');
    });

    it('缩略图：data URL 原样、项目 SVG 读取、缺失回退确定性占位；SVG 转义', async () =>
    {
        const fs = new MemoryFS();
        const asset = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/hero.vgm',
            name: 'Hero <&>',
            sourceTriangles: 100,
            totalClusters: 10,
            thumbnail: 'hero.virtualmesh.thumb.svg',
        });

        expect(await loadVirtualMeshThumbnailDataUrl({ ...asset, thumbnail: 'data:image/png;base64,abc' }, undefined, { fs, hostAvailable: true }))
            .toBe('data:image/png;base64,abc');

        const svg = createVirtualMeshThumbnailSvg(asset);

        expect(svg).toContain('Hero &lt;&amp;&gt;');
        expect(svg).toContain('100 tri');
        expect(createVirtualMeshThumbnailSvg(asset)).toBe(svg);
        await fs.writeString(`${VIRTUAL_MESH_PROJECT_DIR}/hero.virtualmesh.thumb.svg`, svg);
        const loaded = await loadVirtualMeshThumbnailDataUrl(asset, `${VIRTUAL_MESH_PROJECT_DIR}/hero.virtualmesh.json`, { fs, hostAvailable: true });

        expect(loaded).toBe(svgToDataUrl(svg));

        const placeholder = await loadVirtualMeshThumbnailDataUrl(asset, `${VIRTUAL_MESH_PROJECT_DIR}/none.virtualmesh.json`, { fs, hostAvailable: true });

        expect(placeholder.startsWith('data:image/svg+xml')).toBe(true);
        expect(placeholder).toBe(svgToDataUrl(svg));
    });
});
