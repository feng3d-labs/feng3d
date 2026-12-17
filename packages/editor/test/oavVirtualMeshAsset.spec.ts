/**
 * 检查器虚拟几何资产专属控件组合式逻辑（#1062 Phase B）单元测试（mock Vue 生命周期与项目 FS 访问）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createVirtualMeshAsset, type VirtualMeshAsset } from '@feng3d/virtual-mesh';
import type { ProjectVirtualMeshAssetEntry } from '../src/assets/virtualMeshProject';

const hoisted = vi.hoisted(() =>
{
    const state: {
        mountedCallbacks: (() => void)[];
        hostAvailable: boolean;
        projectEntries: ProjectVirtualMeshAssetEntry[];
        fetchManifest: { ok: boolean; payload: unknown; throws?: boolean };
        loadedThumbnail: string;
    } = {
        mountedCallbacks: [],
        hostAvailable: true,
        projectEntries: [],
        fetchManifest: { ok: true, payload: { assets: ['cube.vgm'] } },
        loadedThumbnail: 'data:image/svg+xml,loaded',
    };

    return state;
});

vi.mock('vue', () =>
{
    const ref = <T>(value: T) => ({ value });
    const reactive = <T extends object>(value: T) => value;
    const computed = <T>(getter: () => T) => ({ get value() { return getter(); } });
    const watch = (source: { value?: unknown } | unknown, callback: (value: unknown) => void, options?: { immediate?: boolean }) =>
    {
        if (options?.immediate)
        {
            const value = source && typeof source === 'object' && 'value' in (source as object)
                ? (source as { value?: unknown }).value
                : source;

            callback(value);
        }

        return () => undefined;
    };
    const onMounted = (fn: () => void) => { hoisted.mountedCallbacks.push(fn); };

    return { ref, reactive, computed, watch, onMounted };
});

vi.mock('../src/assets/EditorRS', () => ({
    isHostAvailable: () => hoisted.hostAvailable,
}));

vi.mock('../src/feng3d/virtualMeshPreview', () => ({
    resolvePreviewAssetUrl: (url: string) => url,
}));

vi.mock('../src/assets/virtualMeshProject', () => ({
    listProjectVirtualMeshAssets: async () => hoisted.projectEntries,
    createVirtualMeshThumbnailDataUrl: (asset: VirtualMeshAsset) => `data:image/svg+xml,placeholder:${asset.assetUrl}`,
    loadVirtualMeshThumbnailDataUrl: async () => hoisted.loadedThumbnail,
    resolveVirtualMeshRuntimeReference: async (url: string) => (url.endsWith('.virtualmesh.json') ? 'virtual-mesh/from-descriptor.vgm' : url),
}));

import { useOAVVirtualMeshAsset } from '../src/vue-app/objectview/oav/useOAVVirtualMeshAsset';

function entryFor(asset: VirtualMeshAsset, descriptorPath = 'Assets/virtual-mesh/hero.virtualmesh.json'): ProjectVirtualMeshAssetEntry
{
    return {
        descriptorPath,
        asset,
        runtimeUrl: asset.assetUrl,
        thumbnailDataUrl: `data:image/svg+xml,${asset.name ?? asset.assetUrl}`,
        source: 'descriptor',
    };
}

beforeEach(() =>
{
    hoisted.mountedCallbacks.length = 0;
    hoisted.hostAvailable = true;
    hoisted.projectEntries = [];
    hoisted.fetchManifest = { ok: true, payload: { assets: ['cube.vgm'] } };
    hoisted.loadedThumbnail = 'data:image/svg+xml,loaded';
    vi.stubGlobal('fetch', vi.fn(async () =>
    {
        if (hoisted.fetchManifest.throws) throw new Error('network');

        return {
            ok: hoisted.fetchManifest.ok,
            json: async () => hoisted.fetchManifest.payload,
        };
    }));
});

describe('OAVVirtualMeshAsset 组合式逻辑（#1062 Phase B）', () =>
{
    it('加载项目资产/清单、选择描述/内置资产、解析引用、应用与元数据/缩略图', async () =>
    {
        const hero = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/hero.vgm',
            format: 'vgm',
            name: 'hero',
            sourceTriangles: 100,
            totalClusters: 10,
            totalPages: 2,
            maxLodLevel: 3,
            sourceBytes: 1024,
            thumbnail: 'hero.virtualmesh.thumb.svg',
        });
        const entry = entryFor(hero);

        hoisted.projectEntries = [entry];
        const owner: Record<string, unknown> = {};
        const panel = useOAVVirtualMeshAsset({ name: 'asset', owner, editable: true, attributeViewInfo: { label: '虚拟几何资产' } });

        expect(panel.label.value).toBe('虚拟几何资产');
        expect(panel.currentAsset.value).toBeUndefined();
        expect(panel.metadataText.value).toBe('未设置资产');
        expect(panel.thumbnailUrl.value).toContain('placeholder:');
        expect(hoisted.mountedCallbacks.length).toBe(1);

        hoisted.mountedCallbacks[0]();
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(panel.hostAvailable.value).toBe(true);
        expect(panel.entries.value.length).toBe(1);
        expect(panel.manifestAssets.value).toEqual(['virtual-mesh/cube.vgm']);

        // 空地址提示
        await panel.applyDraft();
        expect(panel.message.value).toBe('资产地址不能为空');

        // 选择项目描述条目 → 写入组件 asset，缩略图/元数据/引用解析更新
        panel.draft.value = 'virtual-mesh/hero.vgm';
        await panel.applyDraft();
        expect(panel.selectedPath.value).toBe(entry.descriptorPath);
        expect((owner.asset as VirtualMeshAsset).assetUrl).toBe('virtual-mesh/hero.vgm');
        expect(panel.thumbnailUrl.value).toBe(entry.thumbnailDataUrl);
        expect(panel.metadataText.value).toContain('VGM');
        expect(panel.metadataText.value).toContain('100 tri');
        expect(panel.metadataText.value).toContain('10 簇');
        expect(panel.metadataText.value).toContain('2 页');
        expect(panel.metadataText.value).toContain('LOD 3');
        expect(panel.metadataText.value).toContain('0.00 MB');
        expect(panel.resolvedUrl.value).toBe('virtual-mesh/hero.vgm');
        expect(panel.message.value).toContain('已应用资产');

        // 选择内置清单资产（无描述条目）→ 新建描述
        await panel.onSelectEntry('virtual-mesh/cube.vgm');
        expect(panel.draft.value).toBe('virtual-mesh/cube.vgm');
        expect((owner.asset as VirtualMeshAsset).assetUrl).toBe('virtual-mesh/cube.vgm');
        expect(panel.message.value).toContain('已应用资产');

        // 解析描述文件引用 → 显示描述解析结果
        panel.draft.value = 'Assets/virtual-mesh/hero.virtualmesh.json';
        await panel.resolveCurrent();
        expect(panel.resolvedUrl.value).toBe('virtual-mesh/from-descriptor.vgm');

        // 刷新项目资产：当前资产命中条目时更新缩略图覆盖
        hoisted.projectEntries = [entry, entryFor(createVirtualMeshAsset({ assetUrl: 'virtual-mesh/other.vgm', name: 'other' }), 'Assets/virtual-mesh/other.virtualmesh.json')];
        owner.asset = createVirtualMeshAsset({ ...entry.asset });
        await panel.refreshProjectAssets();
        expect(panel.entries.value.length).toBe(2);
        expect(panel.thumbnailUrl.value).toBe(entry.thumbnailDataUrl);
    });

    it('直接应用 URL、非法描述拒绝、加载失败静默、既有资产缩略图兜底', async () =>
    {
        hoisted.projectEntries = [];
        hoisted.fetchManifest = { ok: true, payload: { assets: 'bad' } };
        const existing = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/preset.vgm',
            format: 'vgm',
            thumbnail: 'preset.virtualmesh.thumb.svg',
        });
        const owner: Record<string, unknown> = { asset: existing };
        const panel = useOAVVirtualMeshAsset({ name: 'asset', owner, editable: true });

        // immediate watch 会先刷新一次解析（异步）
        await Promise.resolve();
        expect(panel.draft.value).toBe('virtual-mesh/preset.vgm');
        expect(panel.resolvedUrl.value).toBe('virtual-mesh/preset.vgm');

        hoisted.mountedCallbacks[0]();
        for (let i = 0; i < 8; i++) await Promise.resolve();
        // 既有资产带相对缩略图且无项目条目 → 读取缩略图兜底
        expect(panel.thumbnailUrl.value).toBe(hoisted.loadedThumbnail);
        expect(panel.manifestAssets.value).toEqual([]);

        // 直接应用新 URL（无匹配条目）
        panel.draft.value = 'virtual-mesh/direct.vgc';
        await panel.applyDraft();
        expect((owner.asset as VirtualMeshAsset).assetUrl).toBe('virtual-mesh/direct.vgc');
        expect((owner.asset as VirtualMeshAsset).format).toBe('vgc');
        expect(panel.selectedPath.value).toBe('');

        // 非法项目条目被拒绝：owner.asset 不变
        const invalid = { ...entryFor(createVirtualMeshAsset({ assetUrl: 'virtual-mesh/bad.vgm' })), descriptorPath: 'Assets/virtual-mesh/bad.virtualmesh.json' };
        invalid.asset = { ...invalid.asset, assetUrl: '' };
        hoisted.projectEntries = [invalid];
        await panel.refreshProjectAssets();
        const before = owner.asset;

        await panel.onSelectEntry(invalid.descriptorPath);
        expect(owner.asset).toBe(before);
        expect(panel.message.value).toContain('资产描述不合法');

        // 清单响应非 OK / fetch 抛错时静默
        hoisted.fetchManifest = { ok: false, payload: {} };
        await panel.refreshProjectAssets();
        hoisted.fetchManifest = { ok: true, payload: {}, throws: true };
        hoisted.mountedCallbacks[0]();
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(panel.manifestAssets.value).toEqual([]);
    });
});
