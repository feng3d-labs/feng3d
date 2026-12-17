/**
 * #1062 Phase C：资源浏览器虚拟几何缩略图网格辅助单测。
 */
import { describe, expect, it } from 'vitest';
import { createVirtualMeshAsset } from '@feng3d/virtual-mesh';
import {
    createVirtualMeshBrowserThumbnailMap,
    isVirtualMeshBrowserFile,
    resolveVirtualMeshFileThumbnail,
} from '../src/vue-app/views/virtualMeshBrowser';
import type { ProjectVirtualMeshAssetEntry } from '../src/assets/virtualMeshProject';

function entry(overrides: Partial<ProjectVirtualMeshAssetEntry> = {}): ProjectVirtualMeshAssetEntry
{
    const asset = overrides.asset ?? createVirtualMeshAsset({
        assetUrl: 'virtual-mesh/cube.vgm',
        name: 'cube.vgm',
        assetId: 'vm-cube',
        sourceTriangles: 12,
        totalClusters: 1,
    });

    return {
        descriptorPath: 'Assets/virtual-mesh/cube.virtualmesh.json',
        asset,
        runtimeUrl: 'virtual-mesh/cube.vgm',
        thumbnailDataUrl: 'data:image/svg+xml,thumb-cube',
        source: 'descriptor',
        assetId: asset.assetId ?? null,
        ...overrides,
    };
}

describe('资源浏览器虚拟几何缩略图网格辅助（#1062 Phase C）', () =>
{
    it('识别虚拟几何文件（描述 / 原始 .vgm/.vgc / 缩略图），普通文件不命中', () =>
    {
        expect(isVirtualMeshBrowserFile('Assets/virtual-mesh/cube.virtualmesh.json')).toBe(true);
        expect(isVirtualMeshBrowserFile('Assets/virtual-mesh/cube.vgm')).toBe(true);
        expect(isVirtualMeshBrowserFile('Assets/virtual-mesh/a.VGC')).toBe(true);
        expect(isVirtualMeshBrowserFile('Assets/virtual-mesh/cube.virtualmesh.thumb.svg')).toBe(true);
        expect(isVirtualMeshBrowserFile('Assets/cube.vgm')).toBe(true);
        expect(isVirtualMeshBrowserFile('Assets/scenes/main.scene.json')).toBe(false);
        expect(isVirtualMeshBrowserFile('Assets/cube.txt')).toBe(false);
    });

    it('缩略图映射表覆盖描述路径 / Assets 原始资产路径 / 展示名 / assetId', () =>
    {
        const map = createVirtualMeshBrowserThumbnailMap([
            entry(),
            entry({
                descriptorPath: 'Assets/virtual-mesh/hero.virtualmesh.json',
                runtimeUrl: 'virtual-mesh/hero.vgc',
                thumbnailDataUrl: 'data:image/svg+xml,thumb-hero',
                asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/hero.vgc', name: 'Hero', assetId: 'vm-hero' }),
                assetId: 'vm-hero',
            }),
        ]);

        expect(map['Assets/virtual-mesh/cube.virtualmesh.json']).toBe('data:image/svg+xml,thumb-cube');
        expect(map['Assets/virtual-mesh/cube.vgm']).toBe('data:image/svg+xml,thumb-cube');
        expect(map['cube.vgm']).toBe('data:image/svg+xml,thumb-cube');
        expect(map['vm-cube']).toBe('data:image/svg+xml,thumb-cube');
        expect(map['Assets/virtual-mesh/hero.vgc']).toBe('data:image/svg+xml,thumb-hero');
        expect(map['Hero']).toBe('data:image/svg+xml,thumb-hero');
        expect(map['vm-hero']).toBe('data:image/svg+xml,thumb-hero');
    });

    it('文件项缩略图：assetId > 路径 > 标签 优先；虚拟几何文件未命中生成确定性占位；普通文件为空', () =>
    {
        const map: Record<string, string> = {
            id1: 'by-id',
            'Assets/virtual-mesh/a.vgm': 'by-path',
            'a.vgm': 'by-label',
        };

        expect(resolveVirtualMeshFileThumbnail('Assets/virtual-mesh/a.vgm', 'a.vgm', 'id1', map)).toBe('by-id');
        expect(resolveVirtualMeshFileThumbnail('Assets/virtual-mesh/a.vgm', 'a.vgm', undefined, map)).toBe('by-path');
        expect(resolveVirtualMeshFileThumbnail('other/a.vgm', 'a.vgm', undefined, map)).toBe('by-label');
        const placeholderA = resolveVirtualMeshFileThumbnail('Assets/virtual-mesh/new.vgm', 'new.vgm', undefined, {});
        const placeholderB = resolveVirtualMeshFileThumbnail('Assets/virtual-mesh/new.vgm', 'new.vgm', undefined, {});

        expect(placeholderA.startsWith('data:image/svg+xml')).toBe(true);
        expect(placeholderA).toBe(placeholderB);
        expect(resolveVirtualMeshFileThumbnail('Assets/scenes/main.scene.json', 'main.scene', undefined, {})).toBe('');
    });
});
