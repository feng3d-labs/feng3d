/**
 * #1062 Phase C：assetId 间接引用解析（重命名/缺失回退）、项目清单 assetId、批量导入。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createVirtualMeshAsset, validateVirtualMeshAsset } from '@feng3d/virtual-mesh';
import {
    VIRTUAL_MESH_PROJECT_DIR,
    importVirtualMeshToProject,
    listProjectVirtualMeshAssets,
    resolveVirtualMeshAssetId,
    resolveVirtualMeshAssetReference,
    resolveVirtualMeshRuntimeReference,
    type VirtualMeshProjectFS,
} from '../src/assets/virtualMeshProject';
import { importVirtualMeshFilesToProject } from '../src/ui/assets/virtualMeshImport';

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
        return this.files.has(path) || this.entries().includes(path);
    }

    async isDirectory(path: string): Promise<boolean>
    {
        return this.entries().includes(path) && !this.files.has(path);
    }

    async readdirWithTypes(path: string): Promise<{ name: string; directory: boolean }[]>
    {
        const prefix = `${path}/`;

        return this.entries()
            .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
            .map((p) => ({ name: p.slice(prefix.length), directory: !this.files.has(p) }));
    }

    async readdir(path: string): Promise<string[]>
    {
        return (await this.readdirWithTypes(path)).map((e) => e.name);
    }

    async readString(path: string): Promise<string>
    {
        const value = this.files.get(path);

        if (typeof value !== 'string') throw new Error(`no text: ${path}`);

        return value;
    }

    async readArrayBuffer(path: string): Promise<ArrayBuffer>
    {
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

describe('项目资产 assetId 间接引用（#1062 Phase C）', () =>
{
    it('导入写入确定性 assetId；清单带 assetId；.meta.guid 优先', async () =>
    {
        const fs = new MemoryFS();
        const deps = { fs, hostAvailable: true };
        const first = await importVirtualMeshToProject('cube.vgm', cubeBytes, deps);
        const second = await importVirtualMeshToProject('cube.vgm', cubeBytes, deps);

        expect(first.asset.assetId).toBeTruthy();
        expect(first.asset.assetId).toBe(second.asset.assetId);
        expect(first.asset.assetId).toMatch(/^vm[0-9a-f]+$/);
        expect(validateVirtualMeshAsset(first.asset).ok).toBe(true);

        const list = await listProjectVirtualMeshAssets(deps);

        expect(list).toHaveLength(1);
        expect(list[0].assetId).toBe(first.asset.assetId);
        expect(list[0].asset.assetId).toBe(first.asset.assetId);

        // 持久化 .meta.guid 优先于描述内 assetId
        await fs.writeString(`${VIRTUAL_MESH_PROJECT_DIR}/cube.virtualmesh.json.meta`, JSON.stringify({ guid: 'meta-guid-1' }));
        const list2 = await listProjectVirtualMeshAssets(deps);

        expect(list2[0].assetId).toBe('meta-guid-1');
        expect(list2[0].asset!.assetId).toBe('meta-guid-1');
    });

    it('resolveVirtualMeshAssetId：注入解析器优先 / 宿主 .meta 扫描 / 描述内 assetId / 重命名跟随 meta / 缺失', async () =>
    {
        const fs = new MemoryFS();
        const deps = { fs, hostAvailable: true };
        const imported = await importVirtualMeshToProject('cube.vgm', cubeBytes, deps);
        const assetId = imported.asset.assetId!;

        // 无 meta 时按描述内 assetId 命中
        const byEmbedded = await resolveVirtualMeshAssetId(assetId, deps);

        expect(byEmbedded?.assetUrl).toBe('virtual-mesh/cube.vgm');
        expect(byEmbedded?.assetId).toBe(assetId);

        // 注入解析器命中（不扫描）
        const injected = await resolveVirtualMeshAssetId('injected-id', {
            fs,
            hostAvailable: false,
            resolveAssetById: (id) => (id === 'injected-id' ? createVirtualMeshAsset({ assetUrl: 'virtual-mesh/from-rs.vgm', assetId: id }) : null),
        });

        expect(injected?.assetUrl).toBe('virtual-mesh/from-rs.vgm');
        expect(await resolveVirtualMeshAssetId('nope', { fs, hostAvailable: false })).toBeNull();
        expect(await resolveVirtualMeshAssetId('', deps)).toBeNull();

        // 重命名：描述与 .meta 一起改名，meta.guid 保持不变 → 仍能解析到新路径
        const oldDescriptor = `${VIRTUAL_MESH_PROJECT_DIR}/cube.virtualmesh.json`;
        const newDescriptor = `${VIRTUAL_MESH_PROJECT_DIR}/renamed.virtualmesh.json`;

        await fs.writeString(`${oldDescriptor}.meta`, JSON.stringify({ guid: 'stable-guid' }));
        fs.files.set(newDescriptor, await fs.readString(oldDescriptor));
        fs.files.set(`${newDescriptor}.meta`, await fs.readString(`${oldDescriptor}.meta`));
        fs.files.delete(oldDescriptor);
        fs.files.delete(`${oldDescriptor}.meta`);
        const renamedAsset = JSON.parse(await fs.readString(newDescriptor)) as Record<string, unknown>;

        renamedAsset.assetUrl = 'virtual-mesh/renamed.vgm';
        await fs.writeString(newDescriptor, JSON.stringify(renamedAsset));
        const byMeta = await resolveVirtualMeshAssetId('stable-guid', deps);

        expect(byMeta?.assetUrl).toBe('virtual-mesh/renamed.vgm');
        expect(byMeta?.assetId).toBe('stable-guid');
        expect(await resolveVirtualMeshAssetId('missing-guid', deps)).toBeNull();
    });

    it('resolveVirtualMeshAssetReference：assetId 命中 / 缺失回退 assetUrl 并告警 / 两者皆无 / 普通路径', async () =>
    {
        const fs = new MemoryFS();
        const deps = { fs, hostAvailable: true };

        await fs.writeString(
            `${VIRTUAL_MESH_PROJECT_DIR}/hero.virtualmesh.json`,
            JSON.stringify(createVirtualMeshAsset({ assetUrl: 'virtual-mesh/hero.vgm', name: 'Hero', totalClusters: 7, assetId: 'hero-id' })),
        );
        const hit = await resolveVirtualMeshAssetReference(
            createVirtualMeshAsset({ assetId: 'hero-id', assetUrl: 'virtual-mesh/stale.vgm' }),
            undefined,
            deps,
        );

        expect(hit.resolvedVia).toBe('assetId');
        expect(hit.runtimeUrl).toBe('virtual-mesh/hero.vgm');
        expect(hit.warning).toBeNull();
        expect(hit.fallbackToUrl).toBe(false);
        expect(hit.asset?.name).toBe('Hero');
        expect(hit.asset?.totalClusters).toBe(7);
        expect(hit.asset?.assetId).toBe('hero-id');

        const fallback = await resolveVirtualMeshAssetReference(
            createVirtualMeshAsset({ assetId: 'missing-id', assetUrl: 'virtual-mesh/fallback.vgm' }),
            undefined,
            deps,
        );

        expect(fallback.resolvedVia).toBe('url');
        expect(fallback.runtimeUrl).toBe('virtual-mesh/fallback.vgm');
        expect(fallback.fallbackToUrl).toBe(true);
        expect(fallback.warning).toContain('missing-id');
        expect(fallback.warning).toContain('未找到');

        const missing = await resolveVirtualMeshAssetReference(
            createVirtualMeshAsset({ assetId: 'missing-only' }),
            undefined,
            deps,
        );

        expect(missing.resolvedVia).toBe('missing');
        expect(missing.runtimeUrl).toBe('');
        expect(missing.warning).toContain('missing-only');

        const empty = await resolveVirtualMeshAssetReference(createVirtualMeshAsset({}), undefined, deps);

        expect(empty.resolvedVia).toBe('missing');
        expect(empty.runtimeUrl).toBe('');

        const plain = await resolveVirtualMeshAssetReference(
            createVirtualMeshAsset({ assetUrl: 'virtual-mesh/plain.vgm' }),
            undefined,
            deps,
        );

        expect(plain.resolvedVia).toBe('path');
        expect(plain.runtimeUrl).toBe('virtual-mesh/plain.vgm');
        expect(plain.assetId).toBeNull();
    });

    it('resolveVirtualMeshRuntimeReference 支持 assetId:<id> 间接引用，缺失抛出可读错误', async () =>
    {
        const fs = new MemoryFS();
        const deps = { fs, hostAvailable: true };

        await fs.writeString(
            `${VIRTUAL_MESH_PROJECT_DIR}/a.virtualmesh.json`,
            JSON.stringify(createVirtualMeshAsset({ assetUrl: 'virtual-mesh/a.vgm', assetId: 'gid-a' })),
        );
        expect(await resolveVirtualMeshRuntimeReference('assetId:gid-a', undefined, deps)).toBe('virtual-mesh/a.vgm');
        await expect(resolveVirtualMeshRuntimeReference('assetId:nope', undefined, deps)).rejects.toThrow('资产编号未找到');
    });

    it('批量导入：有效文件导入、非法文件收集错误不阻断；无宿主逐个报错', async () =>
    {
        const fs = new MemoryFS();
        const validFile = { name: 'cube.vgm', arrayBuffer: async () => cubeBytes };
        const badFile = { name: 'bad.obj', arrayBuffer: async () => cubeBytes };
        const result = await importVirtualMeshFilesToProject([validFile, badFile], { fs, hostAvailable: true });

        expect(result.imported).toHaveLength(1);
        expect(result.imported[0].asset.assetUrl).toBe('virtual-mesh/cube.vgm');
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0].fileName).toBe('bad.obj');
        expect(result.errors[0].message).toContain('仅支持');

        const noHost = await importVirtualMeshFilesToProject([validFile], { fs, hostAvailable: false });

        expect(noHost.imported).toHaveLength(0);
        expect(noHost.errors).toHaveLength(1);
        expect(noHost.errors[0].message).toContain('未连接宿主项目');
    });
});
