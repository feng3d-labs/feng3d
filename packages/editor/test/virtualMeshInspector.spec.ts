/**
 * 检查器虚拟几何专属配置（#1062 Phase B）：分组/专属 assets 控件/参数覆盖 + 描述表字段一致性。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OBJECT_VIEW_CONFIG } from '../src/configs/objectViewSchema';
import { DATA_TYPE_SCHEMA } from '../src/vue-app/objectview/generated/dataTypeSchema';

describe('VirtualMeshRenderer 检查器专属配置（#1062 Phase B）', () => {
    it('配置包含专属资产控件与流式/剔除/调试字段分组', () => {
        const config = OBJECT_VIEW_CONFIG.VirtualMeshRenderer;

        expect(config).toBeTruthy();
        expect(config?.blocks?.map((b) => b.name)).toEqual([
            '虚拟几何资产',
            '虚拟几何渲染',
            '剔除与调试',
            '流式加载',
            '行为',
        ]);
        expect(config?.attributes?.asset?.component).toBe('OAVVirtualMeshAsset');
        expect(config?.attributes?.asset?.label).toBe('虚拟几何资产');
        for (const field of ['streaming', 'memoryBudgetMB', 'workerCount', 'feedbackMode', 'occlusionCulling', 'visibilityBuffer', 'debugMode', 'materialCount', 'enabled', 'asset']) {
            expect(config?.attributes?.[field]).toBeTruthy();
        }
        // 每个配置字段都必须在生成的类型描述表里
        const schemaFields = new Set((DATA_TYPE_SCHEMA.VirtualMeshRenderer ?? []).map((f) => f.name));

        for (const field of Object.keys(config?.attributes ?? {})) {
            expect(schemaFields.has(field)).toBe(true);
        }
        expect(schemaFields.has('debugMode')).toBe(true);
        expect(schemaFields.has('visibilityBuffer')).toBe(true);
        expect(schemaFields.has('streaming')).toBe(true);
    });

    it('VirtualMeshAsset 资源描述分组覆盖 url/元数据/缩略图', () => {
        const config = OBJECT_VIEW_CONFIG.VirtualMeshAsset;

        expect(config?.blocks?.map((b) => b.name)).toEqual(['资产引用', '导入元数据']);
        expect(config?.attributes?.assetUrl?.label).toBe('资产地址');
        expect(config?.attributes?.thumbnail?.label).toBe('缩略图');
        expect(config?.attributes?.sha256?.label).toBe('SHA-256');
    });

    it('专属控件已注册且组件文件存在', () => {
        const registerSource = readFileSync(
            new URL('../src/vue-app/objectview/registerComponents.ts', import.meta.url),
            'utf8',
        );

        expect(registerSource).toContain("createOAVComponent('OAVVirtualMeshAsset'");
        expect(registerSource).toContain("from './oav/OAVVirtualMeshAsset.vue'");
        const vueSource = readFileSync(
            new URL('../src/vue-app/objectview/oav/OAVVirtualMeshAsset.vue', import.meta.url),
            'utf8',
        );

        expect(vueSource).toContain('data-testid="oav-vm-asset-input"');
        expect(vueSource).toContain('data-testid="oav-vm-thumb"');
        expect(vueSource).toContain('data-testid="oav-vm-asset-resolve"');
    });
});
