import { logic } from 'feng3d';
import type { Object3D } from 'feng3d';
import type { PanelContribution } from '../../plugins';
import type { SlotEntry } from '../../plugins/slots';
import { useEditorStore } from '../stores/editorStore';
import { useSelectionSync } from './useSelectionSync';

/**
 * 面板的「选中自动打开」（issue #44）。
 *
 * ## 它解决什么
 *
 * 动画面板（`AnimationView.vue`）只有选中**挂了 `Animation` 组件**的对象时才有内容。
 * 让用户先选中对象、再自己去标签区找「动画」，是一步没必要的操作；而"所有面板都在选中时
 * 自动打开"显然不行。于是把这条意图放进**清单**（`PanelContribution.openOnSelectionComponent`），
 * 核心只按数据分派——`MainLayout.vue` 不认识"动画"这个词（与落位用 `placement` 同一条纪律）。
 *
 * ## 为什么"只声明了字段的面板"才自动打开
 *
 * 没有被显式声明的面板一律不抢焦点：检查器、层级树这些**常驻**面板在选中时自动切换
 * 会顶掉用户正在看的内容。默认不自动、要就声明——行为可预期。
 *
 * ## 与「读选中纪律」的关系
 *
 * 订阅走 {@link useSelectionSync}（先订阅 + 挂载补一次当前值），不自己 `globalEmitter.on`
 * ——否则面板/主界面在选中发生之后才挂载时会永远收不到（issue #173 的教训）。
 */

/**
 * 选中对象里是否有指定 `__type__` 的组件。
 *
 * 抽成纯函数是为了能脱离 Vue 测试：它只依赖引擎的 `logic()` 分发。
 *
 * @param object3Ds 选中的对象（已过滤掉资源节点）
 * @param typeName 组件的 `__type__`（如 `'Animation'`）
 * @returns 任一所选对象含有该组件时为 `true`
 */
export function selectionHasComponent(object3Ds: readonly Object3D[], typeName: string): boolean
{
    return object3Ds.some((object3D) => !!logic(object3D)?.getComponent(typeName));
}

/**
 * 打开一条面板占用（由界面实现：加标签 / 切标签）。
 *
 * @param entry 插槽占用（含 `slot`，界面靠它找到标签组）
 * @param panel 面板贡献点（`id` 用于定位/新增标签）
 */
export type OpenPanelHandler = (entry: SlotEntry, panel: PanelContribution) => void;

/**
 * 订阅选中变化：选中的对象含有某个面板声明的组件时，把它打开。
 *
 * @param entries 当前全部面板占用（含 `slot`）
 * @param open 真正的"打开并激活"实现（界面提供）
 */
export function usePanelAutoOpen(
    entries: () => readonly SlotEntry[],
    open: OpenPanelHandler,
): void
{
    const editorStore = useEditorStore();

    useSelectionSync(() =>
    {
        const object3Ds = editorStore.selectedObject3Ds;
        if (object3Ds.length === 0) return;

        for (const entry of entries())
        {
            const panel = entry.value as PanelContribution;
            const typeName = panel.openOnSelectionComponent;
            if (typeName && selectionHasComponent(object3Ds, typeName)) open(entry, panel);
        }
    });
}
