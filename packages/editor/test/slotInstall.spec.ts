import { beforeEach, describe, expect, it } from 'vitest';
import { defineComponent } from 'vue';
import { registerPlugins, resetPlugins } from '../src/plugins/registry';
import { notifyPluginStateChanged, resetPluginState } from '../src/plugins/state';
import { resetPluginEnabled, setPluginEnabled } from '../src/plugins/enable';
import { EDITOR_PLUGIN_API_VERSION } from '../src/plugins/apiVersion';
import { getEditorSlots, installEditorSlots, reproject, resetEditorSlots } from '../src/plugins/slots';
import { PANEL_SLOT_BY_PLACEMENT, SCENE_OVERLAY_SLOT } from '../src/plugins/slots/projection';
import type { EditorPluginManifest, PanelViewLoader } from '../src/plugins';

/**
 * 插槽安装点（#276 S2b）。
 *
 * 测的是**串起来的那条链**：`installEditorSlots()` 声明座位 → 投影启用的清单 →
 * 插件状态一变就自动重投。界面侧（`MainLayout.vue` / `SceneView.vue`）读的就是这里的座位内容，
 * 所以这几个用例覆盖的是"界面为什么会有这些东西"。
 *
 * 界面本身（Vue 渲染）由运行期验证负责：`node scripts/editor-plugins.mjs --open --check` + 看画面。
 */

/** 造一个最小的视图 loader */
function loader(name: string): PanelViewLoader
{
    return () => Promise.resolve({ default: defineComponent({ name }) });
}

/** 造一份"两个面板 + 一个浮层"的清单 */
function manifests(): EditorPluginManifest[]
{
    return [
        {
            id: '@feng3d/editor-plugin-hierarchy',
            name: '层级',
            apiVersion: EDITOR_PLUGIN_API_VERSION,
            contributes: {
                panels: [{ id: 'hierarchy', labelKey: 'panels.hierarchy', view: loader('Hierarchy'), placement: 'hierarchy' }],
            },
        },
        {
            id: '@feng3d/editor-plugin-scene',
            name: '场景',
            apiVersion: EDITOR_PLUGIN_API_VERSION,
            contributes: {
                panels: [{ id: 'scene', labelKey: 'panels.scene', view: loader('Scene'), placement: 'main' }],
            },
        },
        {
            id: '@feng3d/editor-plugin-particle',
            name: '粒子',
            apiVersion: EDITOR_PLUGIN_API_VERSION,
            contributes: {
                sceneOverlays: [{ id: 'particle-controller', view: loader('Particle') }],
            },
        },
    ];
}

beforeEach(async () =>
{
    resetPlugins();
    await resetEditorSlots();
    // 下面的往返用例会真的写"用户开关"（持久化在 localStorage）：不清掉会污染后续用例的
    // `resolvePluginEnabled`，表现为"用例单独跑绿、整份跑红"（pluginEnable.spec 里踩过同一个坑）
    resetPluginState();
    localStorage.clear();
});

describe('安装插槽', () =>
{
    it('安装后核心座位已声明，且启用的清单被投影进座位', async () =>
    {
        registerPlugins(manifests());

        const result = installEditorSlots();
        const slots = getEditorSlots();

        // 声明了 4 个面板座位 + 1 个浮层座位
        expect(result.slots).toBe(5);
        expect(slots.declaredSlots()).toContain('panel.hierarchy');
        expect(slots.declaredSlots()).toContain(SCENE_OVERLAY_SLOT);

        // 面板按落位落到对应座位；浮层落到 scene.overlay
        expect(slots.entries(PANEL_SLOT_BY_PLACEMENT.hierarchy).map((entry) => entry.id)).toEqual(['hierarchy']);
        expect(slots.entries(PANEL_SLOT_BY_PLACEMENT.main).map((entry) => entry.id)).toEqual(['scene']);
        expect(slots.entries(SCENE_OVERLAY_SLOT).map((entry) => entry.id)).toEqual(['particle-controller']);
        expect(result.entries).toBe(3);
    });

    it('重复安装是幂等的：座位不重复声明、占用不叠加', async () =>
    {
        registerPlugins(manifests());

        installEditorSlots();
        const second = installEditorSlots();

        expect(second.slots).toBe(5);
        expect(getEditorSlots().entries(PANEL_SLOT_BY_PLACEMENT.hierarchy)).toHaveLength(1);
    });

    it('插件状态一变就**自动**重投（onPluginStateChanged → reproject）', async () =>
    {
        registerPlugins(manifests());
        installEditorSlots();
        expect(getEditorSlots().entries(PANEL_SLOT_BY_PLACEMENT.main)).toHaveLength(1);

        // 模拟"插件被禁用"：清单侧只剩空表，然后照常发一次状态变化通知
        resetPlugins();
        notifyPluginStateChanged();

        // 插槽跟着清空——界面读的就是它，所以面板会立刻消失（issue #169 的验收点）
        expect(getEditorSlots().entries(PANEL_SLOT_BY_PLACEMENT.main)).toEqual([]);
        expect(getEditorSlots().entries(SCENE_OVERLAY_SLOT)).toEqual([]);
        // 座位还在（声明方是渲染方，不随插件状态变）
        expect(getEditorSlots().declaredSlots()).toContain(PANEL_SLOT_BY_PLACEMENT.main);
    });

    it('setPlugin(false) → setPlugin(true) 之后场景面板回到座位（issue #942 的回归）', async () =>
    {
        // 现有用例用「resetPlugins + notifyPluginStateChanged」模拟禁用，绕开了**真实编排路径**；
        // #942 的现象恰恰是"状态是 true、贡献表也正常，但界面上那个面板没回来"，所以这里必须
        // 走 `setPluginEnabled` 本身（它才是浏览器里 `editor.setPlugin` 调的那条链）
        registerPlugins(manifests());
        installEditorSlots();

        const slots = getEditorSlots();
        const scene = '@feng3d/editor-plugin-scene';

        expect(slots.entries(PANEL_SLOT_BY_PLACEMENT.main).map((entry) => entry.id)).toEqual(['scene']);

        expect(setPluginEnabled(scene, false)).toBe(false);
        expect(slots.entries(PANEL_SLOT_BY_PLACEMENT.main)).toEqual([]);

        expect(setPluginEnabled(scene, true)).toBe(true);
        expect(slots.entries(PANEL_SLOT_BY_PLACEMENT.main).map((entry) => entry.id)).toEqual(['scene']);
    });

    it('resetPluginEnabled 清掉用户开关后面板同步回来（不必刷新页面）', async () =>
    {
        registerPlugins(manifests());
        installEditorSlots();

        const slots = getEditorSlots();
        const scene = '@feng3d/editor-plugin-scene';

        setPluginEnabled(scene, false);
        expect(slots.entries(PANEL_SLOT_BY_PLACEMENT.main)).toEqual([]);

        // 「恢复默认」= 清用户开关 → 回到清单默认（这里默认启用）；clearPluginSwitch 会通知重投
        expect(resetPluginEnabled(scene)).toBe(true);
        expect(slots.entries(PANEL_SLOT_BY_PLACEMENT.main).map((entry) => entry.id)).toEqual(['scene']);

        // 开关确实被清掉了（持久化里不再有这一项）
        expect(JSON.parse(localStorage.getItem('feng3d-editor-plugins') ?? '{}')).toEqual({});
    });

    it('重投是**一次原子变化**：面板座位只通知一次，且看到的永远是完整集合（M1 回归）', async () =>
    {
        registerPlugins(manifests());
        installEditorSlots();
        expect(getEditorSlots().entries(PANEL_SLOT_BY_PLACEMENT.main).map((entry) => entry.id)).toEqual(['scene']);

        /** 每次通知时 panel.main 上的条目数（正常应恰好一次、且值为 1） */
        const observed: number[] = [];
        getEditorSlots().onChanged((slot) =>
        {
            if (slot !== PANEL_SLOT_BY_PLACEMENT.main) return;
            observed.push(getEditorSlots().entries(PANEL_SLOT_BY_PLACEMENT.main).length);
        });

        reproject();

        // 若"先撤后加"没整体进同一个批：撤销阶段会逐条通知 → 这里会看到 [0, 0, …, 1]，
        // 界面侧的 `sameTabIds` 守卫随即失效、四个标签区被清空重建（用户手工布局丢失）
        expect(observed).toEqual([1]);
    });

    it('关掉只贡献浮层的插件时，**最终非空**的座位在通知期间不会读到 0（用户布局不被清空）', async () =>
    {
        registerPlugins(manifests());
        installEditorSlots();

        /** 座位 → 每次通知时读到的条目数 */
        const observedCounts = new Map<string, number[]>();
        getEditorSlots().onChanged((slot) =>
        {
            const counts = observedCounts.get(slot) ?? [];
            counts.push(getEditorSlots().entries(slot).length);
            observedCounts.set(slot, counts);
        });

        // 模拟关掉粒子插件（它只贡献 scene.overlay）
        resetPlugins();
        registerPlugins(manifests().filter((manifest) => manifest.id !== '@feng3d/editor-plugin-particle'));
        notifyPluginStateChanged();

        // `scene.overlay` 最终为空是**正确**结果；而 `panel.*` 最终非空——它们在任何一次通知里
        // 都不该被读到 0（那正是"先撤后加"的中间态，会让界面清空标签区）
        for (const slot of getEditorSlots().declaredSlots())
        {
            if (getEditorSlots().entries(slot).length === 0) continue;
            expect(observedCounts.get(slot) ?? []).not.toContain(0);
        }

        // 浮层的占用确实没了（否则上面那条断言可能是"压根没重投"造成的假通过）
        expect(getEditorSlots().entries(SCENE_OVERLAY_SLOT)).toEqual([]);
    });

    it('resetEditorSlots 复位：注册表与订阅一起清掉', async () =>
    {
        registerPlugins(manifests());
        installEditorSlots();

        await resetEditorSlots();

        // 复位后拿到的是**新的**注册表（旧的已 reset），且订阅已解除
        const fresh = getEditorSlots();
        expect(fresh.declaredSlots()).toEqual([]);
        expect(fresh.snapshot().entries).toEqual([]);

        // 再发状态变化不会动到新注册表（旧的订阅已解除）
        notifyPluginStateChanged();
        expect(fresh.snapshot().entries).toEqual([]);
    });
});
