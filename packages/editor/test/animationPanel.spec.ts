import { existsSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Object3D } from 'feng3d';
import {
    ANIMATION_PLUGIN,
    PANEL_PLUGINS,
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
 * 动画面板接线（issue #44）。
 *
 * ## 为什么这些用例值得单独写
 *
 * `AnimationView.vue` 早就写好了，却一直是**孤儿视图**——全仓没有任何引用，构建产物里
 * 不会出现它，用户也就永远看不到动画编辑器。这类"代码写了但没接线"的缺陷，
 * 类型检查与组件自身的测试都发现不了：**没人 import 它，谁也不会报错**。
 *
 * 所以判据放在**接线层**：面板必须在可用面板清单里、能像其它面板一样开关、
 * 视图 loader 指向真实存在的视图文件。真正的浏览器渲染（点开标签、无 pageerror）
 * 由 `e2e/editor.spec.ts` 的动画面板用例守。
 */

beforeEach(() =>
{
    resetPlugins();
    resetPluginState();
    localStorage.clear();
});

describe('动画面板已接线（issue #44）', () =>
{
    it('安装内置插件后，动画面板出现在可用面板清单里', () =>
    {
        installBuiltinPlugins();

        const panels = getPanelContributions();
        const animation = panels.find((panel) => panel.id === 'animation');

        expect(animation, '动画面板必须出现在面板清单里（否则 + 菜单与标签区都看不到它）').toBeDefined();
        expect(animation?.labelKey).toBe('panels.animation');
        expect(animation?.source).toBe(ANIMATION_PLUGIN.id);
        expect(typeof animation?.view).toBe('function');

        // 默认落位在检查器同一组（右下），order 1 排在检查器之后
        expect(getPanelContributionsAt('bottom').map((panel) => panel.id))
            .toEqual(['inspector', 'animation', 'terrain', 'virtualMesh']);
        expect(animation?.order).toBe(1);
    });

    it('动画面板是独立的插件，可以通过清单开关（关掉不抛错、开回来等价）', () =>
    {
        installBuiltinPlugins();
        expect(PANEL_PLUGINS.map((plugin) => plugin.id)).toContain(ANIMATION_PLUGIN.id);

        // 关闭：不抛错，面板从清单里消失（只剩另外 6 个）
        expect(() => setPluginEnabled(ANIMATION_PLUGIN.id, false)).not.toThrow();
        expect(getPanelContributions().map((panel) => panel.id)).not.toContain('animation');
        expect(getPanelContributions().length).toBe(PANEL_PLUGINS.length - 1);

        // 开回来：与关闭前等价
        expect(() => setPluginEnabled(ANIMATION_PLUGIN.id, true)).not.toThrow();
        expect(getPanelContributions().map((panel) => panel.id)).toContain('animation');
        expect(getPanelContributionsAt('bottom').map((panel) => panel.id))
            .toEqual(['inspector', 'animation', 'terrain', 'virtualMesh']);
    });

    it('视图 loader 指向真实存在的 AnimationView.vue（不是指向一个已删除的文件）', () =>
    {
        // 接线最典型的坏法：loader 的 import 路径写错/文件被改名，而构造函数检查发现不了
        // （loader 是惰性的，只有真去渲染时才会失败）。这里至少把"文件存在"钉住，
        // 渲染层由 e2e 守。
        expect(existsSync(new URL('../src/vue-app/views/AnimationView.vue', import.meta.url))).toBe(true);
    });

    it('面板标签在中英文 i18n 里都有翻译（不会在界面上显示原始 key）', () =>
    {
        // `LanguageResources` 是嵌套索引签名（值可能是字符串或子表），取子表后断言
        expect((zh_CN.panels as LanguageResources).animation).toBe('动画');
        expect((en_US.panels as LanguageResources).animation).toBe('Animation');
    });

    it('声明了「选中含 Animation 组件的对象时自动打开」的清单规则', () =>
    {
        installBuiltinPlugins();
        const animation = getPanelContributions().find((panel) => panel.id === 'animation');

        // 规则是纯数据：核心（MainLayout）只按字段分派，不认识 "animation" 这个 id
        expect(animation?.openOnSelectionComponent).toBe('Animation');
    });
});

describe('选中自动打开面板的判据（selectionHasComponent）', () =>
{
    /** 造一个只带 `__type__` 与组件列表的最小对象（组件不需要真实现） */
    function objectWith(components: readonly { __type__: string }[]): Object3D
    {
        return { __type__: 'Object3D', components } as unknown as Object3D;
    }

    it('选中对象里含指定组件时为真，否则为假', () =>
    {
        const animated = objectWith([{ __type__: 'Animation' }]);
        const plain = objectWith([{ __type__: 'MeshRenderer' }]);

        expect(selectionHasComponent([animated], 'Animation')).toBe(true);
        expect(selectionHasComponent([plain], 'Animation')).toBe(false);
        // 多选：任一含该组件即算（其余对象没有组件也不影响）
        expect(selectionHasComponent([plain, animated], 'Animation')).toBe(true);
        expect(selectionHasComponent([], 'Animation')).toBe(false);
    });
});
