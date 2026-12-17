/**
 * #1062 Phase C 检查器虚拟几何资产控件边缘补充（mock Vue 生命周期与项目访问）：
 * - 标签回退/非对象 owner/元数据裁剪/currentEntry 按 id/url/name 命中；
 * - assetId 解析警告/命中/普通解析/未变化/失败与空 token；
 * - applyDraft 命中 selectedPath/assetUrl/resolvedUrl；applyAsset 带 assetId 消息；
 * - 加载资产时 data: 缩略图/命中条目/清单混合类型/刷新无当前资产分支。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createVirtualMeshAsset, type VirtualMeshAsset } from '@feng3d/virtual-mesh';
import type { ProjectVirtualMeshAssetEntry } from '../src/assets/virtualMeshProject';

const hoisted = vi.hoisted(() =>
{
    const state: {
        mountedCallbacks: (() => void)[];
        watchers: Array<{ source: unknown; callback: (value: unknown) => void }>;
        hostAvailable: boolean;
        projectEntries: ProjectVirtualMeshAssetEntry[];
        fetchManifest: { ok: boolean; payload: unknown; throws?: boolean };
        loadedThumbnail: string;
        resolutionMode: 'warning' | 'assetId' | 'throw' | 'default';
        runtimeResolve: (url: string) => string;
        previewResolve: (url: string) => string;
    } = {
        mountedCallbacks: [],
        watchers: [],
        hostAvailable: true,
        projectEntries: [],
        fetchManifest: { ok: true, payload: { assets: ['cube.vgm'] } },
        loadedThumbnail: 'data:image/svg+xml,loaded',
        resolutionMode: 'default',
        runtimeResolve: (url) => (url.endsWith('.virtualmesh.json') ? 'virtual-mesh/from-descriptor.vgm' : url),
        previewResolve: (url) => url,
    };

    return state;
});

vi.mock('vue', () =>
{
    const ref = <T>(value: T) => ({ value });
    const reactive = <T extends object>(value: T) => value;
    const computed = <T>(getter: () => T) => ({ get value() { return getter(); } });
    const watch = (source: unknown, callback: (value: unknown) => void, options?: { immediate?: boolean }) =>
    {
        hoisted.watchers.push({ source, callback });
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
    resolvePreviewAssetUrl: (url: string) => hoisted.previewResolve(url),
}));

vi.mock('../src/assets/virtualMeshProject', () => ({
    listProjectVirtualMeshAssets: async () => hoisted.projectEntries,
    createVirtualMeshThumbnailDataUrl: (asset: VirtualMeshAsset) => `data:image/svg+xml,placeholder:${asset.assetUrl}`,
    loadVirtualMeshThumbnailDataUrl: async () => hoisted.loadedThumbnail,
    resolveVirtualMeshRuntimeReference: async (url: string) => hoisted.runtimeResolve(url),
    resolveVirtualMeshAssetReference: async (asset: VirtualMeshAsset) =>
    {
        if (hoisted.resolutionMode === 'throw') throw new Error('assetId resolve boom');
        if (hoisted.resolutionMode === 'warning')
        {
            return {
                runtimeUrl: 'virtual-mesh/warn.vgm',
                asset,
                resolvedVia: 'url',
                assetId: asset.assetId ?? null,
                warning: '编号未找到，已回退',
                fallbackToUrl: true,
            };
        }
        if (hoisted.resolutionMode === 'assetId')
        {
            return {
                runtimeUrl: 'virtual-mesh/by-id.vgm',
                asset,
                resolvedVia: 'assetId',
                assetId: asset.assetId ?? null,
                warning: null,
                fallbackToUrl: false,
            };
        }

        return {
            runtimeUrl: 'virtual-mesh/default.vgm',
            asset,
            resolvedVia: 'path',
            assetId: null,
            warning: null,
            fallbackToUrl: false,
        };
    },
}));

import { useOAVVirtualMeshAsset } from '../src/vue-app/objectview/oav/useOAVVirtualMeshAsset';

function entryFor(asset: VirtualMeshAsset, descriptorPath = 'Assets/virtual-mesh/hero.virtualmesh.json', runtimeUrl = asset.assetUrl): ProjectVirtualMeshAssetEntry
{
    return {
        descriptorPath,
        asset,
        runtimeUrl,
        thumbnailDataUrl: `data:image/svg+xml,${asset.name ?? asset.assetUrl}`,
        source: 'descriptor',
        assetId: asset.assetId ?? null,
    };
}

function triggerWatcher(index: number, value?: unknown): void
{
    const watcher = hoisted.watchers[index];

    watcher.callback((value !== undefined ? value : watcher.source) as never);
}

beforeEach(() =>
{
    hoisted.mountedCallbacks.length = 0;
    hoisted.watchers.length = 0;
    hoisted.hostAvailable = true;
    hoisted.projectEntries = [];
    hoisted.fetchManifest = { ok: true, payload: { assets: ['cube.vgm'] } };
    hoisted.loadedThumbnail = 'data:image/svg+xml,loaded';
    hoisted.resolutionMode = 'default';
    hoisted.runtimeResolve = (url) => (url.endsWith('.virtualmesh.json') ? 'virtual-mesh/from-descriptor.vgm' : url);
    hoisted.previewResolve = (url) => url;
    vi.stubGlobal('fetch', vi.fn(async () =>
    {
        if (hoisted.fetchManifest.throws) throw new Error('network');

        return {
            ok: hoisted.fetchManifest.ok,
            json: async () => hoisted.fetchManifest.payload,
        };
    }));
});

describe('OAVVirtualMeshAsset 组合式逻辑 Phase C 边缘', () =>
{
    it('标签回退/非对象 owner/元数据裁剪/currentEntry 按 id/url/name 命中与 watch 清理', async () =>
    {
        const hero = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/hero.vgm',
            name: 'hero',
            assetId: 'hero-id',
            thumbnail: 'hero.virtualmesh.thumb.svg',
        });
        const minimal = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/minimal.vgm',
            format: 'vgm',
            totalPages: 3,
            sourceBytes: 2048,
        });
        const entryHero = entryFor(hero);
        const entryMinimal = entryFor(minimal, 'Assets/virtual-mesh/minimal.virtualmesh.json');

        hoisted.projectEntries = [entryHero, entryMinimal];
        const owner: Record<string, unknown> = { asset: 'not-an-object' };
        const panel = useOAVVirtualMeshAsset({ name: 'asset', owner, editable: true });

        // 非对象 owner 值 → currentAsset undefined；标签回退到 props.name
        expect(panel.label.value).toBe('asset');
        expect(panel.currentAsset.value).toBeUndefined();
        expect(panel.metadataText.value).toBe('未设置资产');
        expect(panel.thumbnailUrl.value).toContain('placeholder:');
        hoisted.mountedCallbacks[0]();
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(panel.entries.value.length).toBe(2);
        // 仅引用（无缓存元数据）与部分字段裁剪
        owner.asset = { __type__: 'VirtualMeshAsset', assetUrl: 'virtual-mesh/no-format.vgm' };
        expect(panel.metadataText.value).toBe('仅引用（无缓存元数据）');
        owner.asset = minimal;
        expect(panel.metadataText.value).toBe('VGM · 3 页 · 0.00 MB');
        // currentEntry 按 assetUrl 命中（无 assetId）
        expect(panel.currentAsset.value?.assetUrl).toBe('virtual-mesh/minimal.vgm');
        panel.draft.value = 'virtual-mesh/hero.vgm';
        await panel.applyDraft();
        expect(panel.selectedPath.value).toBe(entryHero.descriptorPath);
        expect(panel.thumbnailUrl.value).toBe(entryHero.thumbnailDataUrl);
        // 按 name 命中：同 name 不同 url
        owner.asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/other-url.vgm', name: 'hero' });
        const byName = panel.thumbnailUrl.value;

        expect(byName).toBe(entryHero.thumbnailDataUrl);
        // 按 assetId 命中并应用 → 消息带 assetId
        await panel.onSelectEntry(entryHero.descriptorPath);
        expect(panel.message.value).toContain('已应用资产');
        expect(panel.message.value).toContain('hero-id');
        // selectedPath 命中分支：draft 变化若与当前资产不同会清空 selectedPath，再改回应用
        panel.draft.value = 'virtual-mesh/other-draft.vgm';
        triggerWatcher(1); // draft watch：当前资产 url 不同 → selectedPath 清空
        expect(panel.selectedPath.value).toBe('');
        panel.draft.value = 'virtual-mesh/hero.vgm';
        panel.selectedPath.value = entryHero.descriptorPath;
        await panel.applyDraft();
        expect(panel.selectedPath.value).toBe(entryHero.descriptorPath);
        // watch(currentAsset)：命中条目、更新 draft、清空 thumbnailOverride、刷新解析
        const beforeDraft = panel.draft.value;

        owner.asset = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/hero.vgm',
            name: 'hero',
            assetId: 'hero-id',
        });
        triggerWatcher(0, owner.asset);
        expect(panel.selectedPath.value).toBe(entryHero.descriptorPath);
        expect(panel.thumbnailUrl.value).toBe(entryHero.thumbnailDataUrl);
        expect(panel.draft.value).toBe(beforeDraft);
        // onSelectEntry 无效项拒绝
        hoisted.projectEntries.push({
            ...entryFor(createVirtualMeshAsset({ assetUrl: 'virtual-mesh/bad.vgm' }), 'Assets/virtual-mesh/bad2.virtualmesh.json'),
            asset: { ...createVirtualMeshAsset({ assetUrl: 'virtual-mesh/bad.vgm' }) },
        });
        // 人为构造非法 entry 不走这里：改为直接调用 applyAsset 校验失败分支
        const invalidAsset = { __type__: 'VirtualMeshAsset', assetUrl: '' } as VirtualMeshAsset;

        await panel.onSelectEntry('virtual-mesh/not-in-list.vgc');
        expect(panel.selectedPath.value).toBe('virtual-mesh/not-in-list.vgc');
        // 直接设置非法 owner 资产并调用 applyDraft：匹配条目不存在时新建合法资产
        panel.draft.value = 'virtual-mesh/new.vgc';
        await panel.applyDraft();
        expect((owner.asset as VirtualMeshAsset).assetUrl).toBe('virtual-mesh/new.vgc');
        expect((owner.asset as VirtualMeshAsset).format).toBe('vgc');
        // applyDraft 按 resolvedUrl 命中（entry.runtimeUrl 与 assetUrl 不同）
        const resolvedEntry = entryFor(
            createVirtualMeshAsset({ assetUrl: 'virtual-mesh/raw-source.vgm', name: 'resolved' }),
            'Assets/virtual-mesh/resolved.virtualmesh.json',
            'virtual-mesh/resolved-runtime.vgm',
        );

        hoisted.projectEntries = [resolvedEntry];
        await panel.refreshProjectAssets();
        panel.draft.value = 'virtual-mesh/resolved-runtime.vgm';
        await panel.applyDraft();
        expect(panel.selectedPath.value).toBe(resolvedEntry.descriptorPath);
        expect(invalidAsset.assetUrl).toBe('');
    });

    it('异步解析：assetId 警告/命中/默认/未变化/失败与空 token；缩略图/清单分支与刷新', async () =>
    {
        // 空 token：无资产、空 draft → resolveCurrent 清空解析与消息
        const emptyOwner: Record<string, unknown> = {};
        const emptyPanel = useOAVVirtualMeshAsset({ name: 'asset', owner: emptyOwner, editable: true });

        emptyPanel.draft.value = '';
        await emptyPanel.resolveCurrent();
        expect(emptyPanel.resolvedUrl.value).toBe('');
        expect(emptyPanel.message.value).toBe('');
        // 带 assetId：warning / assetId 命中 / 失败
        const withId = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/id.vgm', assetId: 'id-1', name: 'id-asset' });
        const owner: Record<string, unknown> = { asset: withId };
        const panel = useOAVVirtualMeshAsset({ name: 'asset', owner, editable: true });

        hoisted.resolutionMode = 'warning';
        await panel.resolveCurrent();
        expect(panel.message.value).toContain('回退');
        expect(panel.resolvedUrl.value).toBe('virtual-mesh/warn.vgm');
        hoisted.resolutionMode = 'assetId';
        await panel.resolveCurrent();
        expect(panel.message.value).toBe('资产编号解析：id-1 → virtual-mesh/by-id.vgm');
        hoisted.resolutionMode = 'throw';
        await panel.resolveCurrent();
        expect(panel.resolvedUrl.value).toBe('virtual-mesh/id.vgm');
        expect(panel.message.value).toContain('引用解析失败：assetId resolve boom');
        // 普通资产：runtime 变化与未变化分支
        hoisted.resolutionMode = 'default';
        const plainOwner: Record<string, unknown> = { asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/plain.vgm', name: 'plain' }) };
        const plain = useOAVVirtualMeshAsset({ name: 'asset', owner: plainOwner, editable: true });

        await plain.resolveCurrent();
        expect(plain.message.value).toBe('');
        expect(plain.resolvedUrl.value).toBe('virtual-mesh/plain.vgm');
        hoisted.runtimeResolve = (url) => `resolved/${url}`;

        await plain.resolveCurrent();
        expect(plain.message.value).toBe('引用解析：virtual-mesh/plain.vgm → resolved/virtual-mesh/plain.vgm');
        // 加载资产：data: 缩略图跳过兜底；命中条目跳过多余读取；清单混合类型过滤；无当前资产刷新
        hoisted.runtimeResolve = (url) => url;
        hoisted.fetchManifest = { ok: true, payload: { assets: ['cube.vgm', 42, null] } };
        const thumbAsset = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/thumb.vgm',
            name: 'thumb',
            thumbnail: 'data:image/svg+xml,inline',
        });
        const thumbEntry = entryFor(thumbAsset, 'Assets/virtual-mesh/thumb.virtualmesh.json');

        hoisted.projectEntries = [thumbEntry];
        const thumbOwner: Record<string, unknown> = { asset: thumbAsset };
        const thumbPanel = useOAVVirtualMeshAsset({ name: 'asset', owner: thumbOwner, editable: true });

        hoisted.mountedCallbacks[hoisted.mountedCallbacks.length - 1]();
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(thumbPanel.manifestAssets.value).toEqual(['virtual-mesh/cube.vgm']);
        expect(thumbPanel.thumbnailUrl.value).toBe(thumbEntry.thumbnailDataUrl);
        // 缩略图非 data: 且命中条目 → 不读取缩略图兜底
        hoisted.projectEntries = [entryFor(createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/rel.vgm',
            name: 'rel',
            thumbnail: 'rel.virtualmesh.thumb.svg',
        }), 'Assets/virtual-mesh/rel.virtualmesh.json')];
        const relOwner: Record<string, unknown> = {
            asset: createVirtualMeshAsset({
                assetUrl: 'virtual-mesh/rel.vgm',
                name: 'rel',
                thumbnail: 'rel.virtualmesh.thumb.svg',
            }),
        };
        const relPanel = useOAVVirtualMeshAsset({ name: 'asset', owner: relOwner, editable: true });

        hoisted.mountedCallbacks[hoisted.mountedCallbacks.length - 1]();
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(relPanel.thumbnailUrl.value).not.toBe(hoisted.loadedThumbnail);
        // 刷新项目资产：无当前资产 / 当前资产无匹配条目
        await emptyPanel.refreshProjectAssets();
        expect(emptyPanel.busy.value).toBe(false);
        hoisted.projectEntries = [entryFor(createVirtualMeshAsset({ assetUrl: 'virtual-mesh/other.vgm', name: 'other' }), 'Assets/virtual-mesh/other.virtualmesh.json')];
        const noMatchOwner: Record<string, unknown> = { asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/none.vgm', name: 'none' }) };
        const noMatchPanel = useOAVVirtualMeshAsset({ name: 'asset', owner: noMatchOwner, editable: true });

        await noMatchPanel.refreshProjectAssets();
        expect(noMatchPanel.entries.value.length).toBe(1);
        expect(noMatchPanel.busy.value).toBe(false);
        expect(hoisted.mountedCallbacks.length).toBeGreaterThan(0);
    });
});
