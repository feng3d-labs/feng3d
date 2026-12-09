import { getContributionTable, getPluginStatus, resetPluginEnabled, setPluginEnabled } from '../../plugins';
import { resolvePanelSlot } from '../../plugins/panelSlot';

/**
 * 编辑器插件与贡献表（只读）。
 *
 * ## 为什么需要它
 *
 * 插件一旦多起来，「界面上这个东西是哪来的、这个编辑器上装了什么」必须能一条命令查清；
 * 否则插件化只是把不可控从代码挪到了配置里——出了问题只能去读 `MainLayout.vue` 或翻注册代码。
 * DSH 把「可检视」当作插件机制的一部分（`--dump-config` 不启动就能看合成后的配置树），
 * 这里对应的是 `editor.plugins`（issue #168）。
 *
 * ## 返回什么
 *
 * - `plugins`：**全部**已注册插件（含被禁用的——设置面板要靠它开回来），每个带
 *   `enabled` / `required` / `defaultEnabled` / `userSwitch` 与各类贡献数量
 * - `panels` / `sceneOverlays` / `logics` / `typeAttributeViews` / `bridgeMethods`：
 *   **启用插件**的贡献点，每个都带来源插件 id（`source`）
 * - `overridePolicy`：同名贡献点当前怎么处理——现在是 `reject`（直接拒绝注册），
 *   分层覆盖由 issue #171 引入。如实报告而不是回一个恒空的"覆盖列表"，
 *   调用方才知道"看到的顺序是不是覆盖后的结果"
 *
 * 输出做过分寸控制：不返回视图 loader、也不返回 Logic **类本身**——都是函数，
 * dump 出来是一串压缩源码；只报名字与来源（`test/pluginTable.spec.ts` 有守门用例）。
 */
export function editorPlugins(): unknown
{
    const table = getContributionTable();

    return {
        pluginCount: table.plugins.length,
        enabledPluginCount: table.plugins.filter((plugin) => plugin.enabled).length,
        panelCount: table.panels.length,
        sceneOverlayCount: table.sceneOverlays.length,
        logicCount: table.logics.length,
        typeAttributeViewCount: table.typeAttributeViews.length,
        bridgeMethodCount: table.bridgeMethods.length,
        aiToolCount: table.aiTools.length,
        overridePolicy: table.overridePolicy,
        // 用户覆盖层（issue #171）：本地 patch 有没有、从哪读的、覆盖了什么。
        // 它不入库，所以"当前到底有没有用户层"必须能一眼看到
        userPatch: table.userPatch,
        plugins: table.plugins,
        // 面板给出**位置（座位名 + 落位缩写）**、i18n 键、来源层与被覆盖者：
        // 排查"为什么某个面板不在界面上 / 被谁挪走了"要看这些。
        // `slot` 是渲染方真正读的东西（#276 S3），`placement` 是糖；两个都给，便于对照旧文档与旧 patch
        // `overriddenBy` **总是**给出（空数组也一样）：省掉空数组曾让 CLI 读到 undefined 崩掉——
        // 字段时有时无比多几十字节难查得多
        panels: table.panels.map((panel) => ({
            id: panel.id,
            source: panel.source,
            layer: panel.layer,
            overriddenBy: panel.overriddenBy,
            slot: resolvePanelSlot(panel),
            ...(panel.placement === undefined ? {} : { placement: panel.placement }),
            labelKey: panel.labelKey,
            ...(panel.order === undefined ? {} : { order: panel.order }),
        })),
        sceneOverlays: table.sceneOverlays.map((overlay) => ({
            id: overlay.id,
            source: overlay.source,
            layer: overlay.layer,
            overriddenBy: overlay.overriddenBy,
            ...(overlay.order === undefined ? {} : { order: overlay.order }),
        })),
        // Logic / 属性控件 / 桥接方法都是扁平表（无落位、无顺序语义），原样给出即可
        logics: table.logics,
        typeAttributeViews: table.typeAttributeViews,
        bridgeMethods: table.bridgeMethods,
        // AI 工具（#281 路径 A）：MCP 侧在 `tools/list` 时读它做增量合并——
        // 于是"AI 现在能用哪些**插件贡献的**工具"在 `editor.plugins` 里直接看得到
        aiTools: table.aiTools,
        hint: '贡献点按落位与 order 排序；`source` 是贡献它的插件 id、`layer` 是所在层'
            + '（builtin < plugin < user），`overriddenBy` 列出被它盖住的下层来源。'
            + '被禁用的插件也会出现在 plugins 里（enabled=false），但它的贡献点不在下面各表里；'
            + '开关用 `editor.setPlugin`，用户覆盖层见 userPatch。',
    };
}

/**
 * 启用/禁用一个插件（issue #169）。
 *
 * 只改**编辑器状态**与引擎侧的贡献点注册，不碰场景数据，因此和 `selection.set` 一样
 * 走只读通道（不受「AI 写能力」开关约束）。
 *
 * @param params `{ id: string, enabled: boolean }`
 * @returns `{ id, enabled, required }`：实际生效的状态；插件不存在时抛出
 * @throws 插件不存在或参数不合法时抛出（错误信息里列出可用 id——否则调用方只能靠猜）
 */
export function editorSetPlugin(params: Record<string, unknown>): unknown
{
    const id = params.id;
    if (typeof id !== 'string' || id.length === 0) throw new Error('需要参数 id（插件 id，见 editor.plugins）');
    if (typeof params.enabled !== 'boolean') throw new Error('需要参数 enabled（true / false）');

    const after = setPluginEnabled(id, params.enabled);
    if (after === null)
    {
        const available = getContributionTable().plugins.map((plugin) => plugin.id);

        throw new Error(`没有这个插件：${id}；可用：${available.join(', ')}`);
    }

    return {
        id,
        enabled: after,
        // 必需插件拒绝关闭时如实说明，免得调用方以为自己的请求"静默失效"了
        required: after === true && params.enabled === false,
    };
}

/**
 * 清掉某个插件的**用户开关**，让它回到「跟着清单默认走」（issue #942）。
 *
 * ## 为什么需要它
 *
 * `editor.setPlugin` 的开关是**持久化**的（localStorage，键 `feng3d-editor-plugins`）。
 * 设置面板里有「恢复默认」，但 AI / CLI 没有任何出口——一旦把某个插件设成不该有的状态，
 * 只能去 DevTools 里 `localStorage.removeItem(...)` 再刷新页面。
 *
 * 这条方法补的就是那个出口：与界面上的「恢复默认」是**同一个实现**
 * （`plugins/enable.ts` 的 `resetPluginEnabled`），同样会把状态变化落到贡献点上
 * （Logic 重新登记 / 插槽重投），不需要再刷新。
 *
 * 注意它清的是**用户开关**，不是「重新应用一次」：清掉之后该插件跟随清单默认
 * （以及用户 patch 的设定），所以清完的状态由 `resolvePluginEnabled` 决定，可能仍是 `true`。
 *
 * 只改编辑器状态与引擎侧注册，不碰场景数据 → 与 `editor.setPlugin` 一样走只读通道。
 *
 * @param params `{ id: string }`
 * @returns `{ id, enabled, userSwitch }`：清完之后**实际生效**的启用状态，以及用户开关是否还在
 * @throws 插件不存在或参数不合法时抛出（错误信息里列出可用 id——否则调用方只能靠猜）
 */
export function editorResetPlugin(params: Record<string, unknown>): unknown
{
    const id = params.id;
    if (typeof id !== 'string' || id.length === 0) throw new Error('需要参数 id（插件 id，见 editor.plugins）');

    const after = resetPluginEnabled(id);
    if (after === null)
    {
        const available = getContributionTable().plugins.map((plugin) => plugin.id);

        throw new Error(`没有这个插件：${id}；可用：${available.join(', ')}`);
    }

    return {
        id,
        enabled: after,
        // 回读而不是假设：`resetPluginEnabled` 对"本来就没有用户开关"的插件是静默无操作，
        // 调用方要能分清"清掉了"与"本来就没有"
        userSwitch: getPluginStatus(id)?.userSwitch ?? false,
    };
}
