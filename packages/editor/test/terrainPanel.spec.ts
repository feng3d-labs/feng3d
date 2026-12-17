import { existsSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Object3D } from 'feng3d';
import {
    PANEL_PLUGINS,
    TERRAIN_PLUGIN,
    getPanelContributions,
    getPanelContributionsAt,
    installBuiltinPlugins,
    resetPluginState,
    resetPlugins,
    setPluginEnabled,
} from '../src/plugins';
import { selectionHasComponent } from '../src/vue-app/composables/usePanelAutoOpen';
import { en_US } from '../src/utils/i18n/en_US';
import { zh_CN } from '../src/utils/i18n/zh_CN';
import type { LanguageResources } from '../src/utils/i18n';

/**
 * 地形面板接线（issue #8）。
 *
 * `TerrainView.vue` 已经实现地形编辑 UI，却没有任何清单引用它，因此构建产物与编辑器界面
 * 都不会出现这个面板。这里守三件事：面板注册、独立开关，以及选中地形组件时自动打开。
 */
beforeEach(() =>
{
    resetPlugins();
    resetPluginState();
    localStorage.clear();
});

describe('地形面板已接线（issue #8）', () =>
{
    it('安装内置插件后，地形面板出现在可用面板清单里', () =>
    {
        installBuiltinPlugins();

        const terrain = getPanelContributions().find((panel) => panel.id === 'terrain');

        expect(terrain, '地形面板必须出现在面板清单里').toBeDefined();
        expect(terrain?.labelKey).toBe('panels.terrain');
        expect(terrain?.source).toBe(TERRAIN_PLUGIN.id);
        expect(typeof terrain?.view).toBe('function');
        expect(getPanelContributionsAt('bottom').map((panel) => panel.id))
            .toEqual(['inspector', 'animation', 'terrain', 'virtualMesh']);
        expect(terrain?.order).toBe(2);
    });

    it('地形面板可以通过插件清单开关，关开都不抛错', () =>
    {
        installBuiltinPlugins();
        expect(PANEL_PLUGINS.map((plugin) => plugin.id)).toContain(TERRAIN_PLUGIN.id);

        expect(() => setPluginEnabled(TERRAIN_PLUGIN.id, false)).not.toThrow();
        expect(getPanelContributions().map((panel) => panel.id)).not.toContain('terrain');

        expect(() => setPluginEnabled(TERRAIN_PLUGIN.id, true)).not.toThrow();
        expect(getPanelContributions().map((panel) => panel.id)).toContain('terrain');
    });

    it('视图 loader 指向真实存在的 TerrainView.vue', () =>
    {
        expect(existsSync(new URL('../src/vue-app/components/TerrainView.vue', import.meta.url))).toBe(true);
    });

    it('面板标签在中英文 i18n 里都有翻译', () =>
    {
        expect((zh_CN.panels as LanguageResources).terrain).toBe('地形');
        expect((en_US.panels as LanguageResources).terrain).toBe('Terrain');
    });

    it('选中含 Terrain 组件的对象时声明自动打开', () =>
    {
        installBuiltinPlugins();

        const terrain = getPanelContributions().find((panel) => panel.id === 'terrain');
        expect(terrain?.openOnSelectionComponent).toBe('Terrain');
    });
});

describe('地形选中自动打开判据（issue #8）', () =>
{
    it('任一所选对象含 Terrain 组件时命中', () =>
    {
        const plain = {
            __type__: 'Object3D',
            components: [{ __type__: 'MeshRenderer' }],
        } as unknown as Object3D;
        const terrain = {
            __type__: 'Object3D',
            components: [{ __type__: 'Terrain' }],
        } as unknown as Object3D;

        expect(selectionHasComponent([plain], 'Terrain')).toBe(false);
        expect(selectionHasComponent([plain, terrain], 'Terrain')).toBe(true);
        expect(selectionHasComponent([], 'Terrain')).toBe(false);
    });
});
