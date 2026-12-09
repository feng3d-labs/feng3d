import type { Component } from 'vue';
import type { AttributeTypeDefinition, DataTypeSchema, ObjectViewConfigMap } from 'feng3d';
// 面板座位名（`PanelSlot = 'panel.hierarchy' | …`）定义在 `panelSlot.ts`，这里是**纯类型**的反向引用：
// 编译后会被擦除，运行期没有环。座位名是插件清单契约的一部分，所以清单类型要收窄到"面板能用的那四个"
import type { PanelSlot } from './panelSlot';

/**
 * 编辑器插件的清单类型（纯数据）。
 *
 * ## 为什么是"清单"而不是"注册调用"
 *
 * DSH 判断一个包是不是插件，靠的是 `package.json` 里的**声明**（`dsh.bundle.patch`），
 * 而不是 "import 它就会产生副作用"。这条与本仓 **R2（零模块级副作用）** 天然一致，
 * 而编辑器此前恰好走反面：`registerLogic` 等注册散在模块顶层，"有哪些功能"取决于
 * import 图的执行顺序。
 *
 * 所以这里把两件事分开：
 *
 * 1. **清单**（本文件的类型 + `builtin.ts` 的字面量）——纯数据，import 它不产生任何注册；
 * 2. **注册**（`registry.ts` 的 `registerPlugins`）——由核心在启动时**显式**调用。
 *
 * 这样"有哪些功能"是可 dump 的清单，而不是执行顺序的副产物（见 issue #170）。
 *
 * ## 怎么加一个插件
 *
 * 写一份清单，把视图用 `view: () => import('...')` 挂上，然后让核心注册它即可——
 * **不需要改 `MainLayout.vue` / `SceneView.vue`**（面板与浮层都按贡献点渲染）。
 */

/**
 * 面板的默认落位（主界面四块 TabPanel）。
 *
 * 它只决定**默认**放在哪里；用户可以把它加到任意位置（TabPanel 的 + 菜单列出全部面板）。
 */
export type PanelPlacement = 'hierarchy' | 'main' | 'project' | 'bottom';

/**
 * 视图来源：一个**动态导入**。
 *
 * 刻意只收 loader（而不是组件本身），有三个好处：
 * - 清单保持纯数据，单元测试不需要 Vue 单文件组件编译（不必为测试打开 SFC 插件）；
 * - 视图按需加载——编辑器启动时不必把所有面板的视图都拉起来（默认最小）；
 * - 与"插件可以后装"一致：清单描述"去哪里取视图"，而不是"现在就持有视图"。
 *
 * @returns 视图模块的 Promise（`{ default: Component }`）
 */
export type PanelViewLoader = () => Promise<unknown>;

/** 面板贡献点的公共字段（位置字段见 {@link PanelContribution}） */
export interface PanelContributionFields
{
    /** 面板 id（全局唯一；重复会被注册表拒绝） */
    readonly id: string;

    /** 标签文字的 i18n 键（如 `panels.hierarchy`） */
    readonly labelKey: string;

    /** 视图来源 */
    readonly view: PanelViewLoader;

    /** 同**座位**内的顺序（数字小的在前；省略按注册顺序） */
    readonly order?: number;

    /** 标签图标（Iconify 名，如 `mdi:file`） */
    readonly icon?: string;

    /**
     * 「选中对象里含这个 `__type__` 的组件时，自动打开本面板」（省略 = 不自动打开）。
     *
     * 动画面板（issue #44）用它：选中挂了 `Animation` 组件的对象时，用户要看的几乎必然是
     * 动画时间轴，于是面板自动打开并激活。
     *
     * 为什么是**清单里的纯数据字段**而不是写死在某处：自动打开是"这个面板自身的意图"，
     * 核心（`MainLayout.vue`）不必认识"动画"这个概念——它只按字段分派，
     * 与面板落位靠 `placement` / `slot` 是同一条纪律（加一个面板不必改布局）。
     *
     * 只在**有选中对象**时判定；空选中不会自动打开任何面板。
     */
    readonly openOnSelectionComponent?: string;
}

/**
 * 面板贡献点：往主界面加一个标签页。
 *
 * ## 位置必须给一个（#276 S3）
 *
 * | 字段 | 含义 | 用途 |
 * |---|---|---|
 * | `slot` | **面板座位名**（`'panel.hierarchy'` / `'panel.main'` / `'panel.project'` / `'panel.bottom'`） | **正式写法**：插件声明"我落在哪个座位"，核心改布局时插件不必跟着改 |
 * | `placement` | 四个**落位缩写**（`'hierarchy'` / `'main'` / `'project'` / `'bottom'`） | **糖**：等价于对应座位；既有内置清单与用户 patch 都用它，保留它是为了**平滑演进**而非破坏性改名 |
 *
 * 两个都给时**以 `slot` 为准**（`placement` 留作对照与诊断）。
 * 类型上用联合表达"至少一个"——两个都不写，编译期就过不去（解析见 `panelSlot.ts`）。
 */
export type PanelContribution = PanelContributionFields & (
    | { readonly slot: PanelSlot; readonly placement?: PanelPlacement }
    | { readonly placement: PanelPlacement; readonly slot?: PanelSlot }
);

/** 场景浮层贡献点：往场景视图上叠一层 UI */
export interface SceneOverlayContribution
{
    /** 浮层 id（全局唯一） */
    readonly id: string;

    /** 视图来源 */
    readonly view: PanelViewLoader;

    /** 叠放顺序（数字小的在下层；省略按注册顺序） */
    readonly order?: number;
}

/**
 * 清单里持有的 Logic 工厂函数（issue #653）。
 *
 * `registerLogic` 只接受工厂函数，class 构造函数（只有构造签名、没有调用签名）
 * 不再可注册。编辑器里每个 Logic 都是**工厂函数**（`function xxxLogic(data)`，
 * 只有 `logic()` 能创建，见 AGENTS.md §3）；清单里存的就是 `xxxLogic` 这个函数本身。
 *
 * 类型描述"这是一个能把 `__type__` 数据变成 Logic 实例的函数"，
 * 结构判据由调用签名承担：误把任意对象写进清单会被类型检查挡住。
 */
export type LogicFactoryRef = (data: never) => unknown;

/**
 * Logic 贡献点：声明"某个 `__type__` 由哪个 Logic 实现"。
 *
 * 为什么 Logic 也要走清单：`registerLogic` 写在模块顶层时，
 * "编辑器有哪些 Logic"取决于 **import 图的执行顺序**——只有真跑起来才知道，
 * 漏 import 一个文件就等于该类型静默失去行为（`logic()` 返回 null）。
 * 搬进清单后这份清单是可 dump、可检查的数据（issue #170）。
 *
 * 与面板/浮层的区别：这里放的是**工厂函数本身**而不是动态导入的 loader——
 * 清单被安装时就要注册，注册需要拿到工厂；而 Logic 类本就在编辑器的
 * import 图里（编辑器自己的功能），没有按需加载的需要。
 */
export interface LogicContribution
{
    /** `__type__` 字面量（全局唯一；重复会被注册表拒绝） */
    readonly name: string;

    /** 实现该类型的 Logic 工厂函数（`xxxLogic`） */
    readonly logic: LogicFactoryRef;
}

/** 一个插件贡献什么 */
export interface PluginContributions
{
    /** 主界面面板 */
    readonly panels?: readonly PanelContribution[];

    /** 场景视图上的浮层 */
    readonly sceneOverlays?: readonly SceneOverlayContribution[];

    /** Logic（`__type__` → Logic 类） */
    readonly logics?: readonly LogicContribution[];

    /** 属性面板（objectview）的类型配置 */
    readonly objectView?: ObjectViewContribution;

    /** 桥接方法（AI 通道） */
    readonly bridgeMethods?: readonly BridgeMethodContribution[];

    /**
     * AI 工具（#281 路径 A）：把方法**以 AI 看得懂的样子**暴露出去。
     *
     * 为什么单独一个贡献点：`bridgeMethods` 只说"这个方法存在"，而 AI 需要的是
     * "它叫什么、干什么、参数长什么样"（`description` + `inputSchema`）。
     * MCP 工具表此前**硬编码**在 `scripts/editor-mcp-server.mjs` 里，于是**插件加的方法 AI 用不上**——
     * 除非回本仓改脚本（评估与两条路径见 `docs/EDITOR_AI_BRIDGE.md` §15）。
     */
    readonly aiTools?: readonly AiToolContribution[];
}

/**
 * AI 工具贡献点（#281 路径 A）。
 *
 * 全是**纯数据**（符合 R3）：MCP 侧直接拿它当工具定义用，不做任何解释。
 * 与 `BridgeMethodContribution` 的分工：那边说"方法存在且怎么执行"，这边说"AI 眼里它长什么样"。
 */
export interface AiToolContribution
{
    /** MCP 工具名（`snake_case`，如 `scene_add`；同层重复会被注册表拒绝） */
    readonly name: string;

    /** 转发到哪个方法：桥接方法名（`scene.add`）或宿主方法（`host.build.run`） */
    readonly method: string;

    /** 给 AI 看的说明——**可发现性全靠它**（太短会被 MCP 一致性门禁拦下） */
    readonly description: string;

    /** 入参 JSON Schema（与 MCP 工具的 `inputSchema` 同形） */
    readonly inputSchema: Record<string, unknown>;
}

/**
 * 桥接方法贡献点：往 AI 桥接的方法表里加一个方法。
 *
 * 为什么桥接方法也要归插件：方法的**可用性应当跟着功能走**——关掉变换工具插件后
 * `editor.setTool` 就该从方法表里消失，而不是留着一个必然报错的方法。
 * 方法表是**每次请求现算**的（见 `bridge/EditorBridge.ts`），所以关掉立刻生效。
 *
 * 处理器就地放在清单里（而不是再套一层 loader）：这些方法体量很小、且必须与插件同生共死。
 */
export interface BridgeMethodContribution
{
    /** 方法名（如 `editor.setTool`；重复会被注册表拒绝） */
    readonly name: string;

    /**
     * 是否是写通道方法（受「AI 写能力」开关约束、并把本次新出现的报错带回去）。
     *
     * 像 `editor.setTool` 这种只改编辑器 UI 状态、不碰场景数据的，按只读方法处理
     * ——与核心的 `selection.set` 同一口径。
     */
    readonly write?: boolean;

    /**
     * AI 眼里这个方法长什么样（#281 **路径 B**）。
     *
     * 与 `contributes.aiTools`（路径 A）的分工：路径 A 是**另写一份**工具声明
     * （`aiTools: [{ name, method, description, inputSchema }]`）；路径 B 是**方法自带**元数据
     * ——同一个方法不必在清单里写两遍。
     *
     * **进度（2026-10-05：两截都已完成）**：
     * - 第一截：这两个字段**已经被注册表带进贡献表**（`getContributionTable()` 的 `bridgeMethods`），
     *   即"从方法注册处能取到描述"成立；
     * - 第二截：**MCP 侧（`scripts/editor-mcp-server.mjs` 的 `listTools`）已经消费它们** ——
     *   带 `description` 的方法会自动成为一个 AI 工具（工具名 = 方法名把 `.` 换 `_`）。
     *
     * 两路同名时 **路径 A（`aiTools`，显式声明）赢**，路径 B 的那条记进 `shadowed` 提示。
     * **样板插件已经切到 B**（2026-10-05）：它的 `aiTools` 声明**已删除**，只留方法自带元数据 ——
     * 于是"给方法写说明就成了 AI 工具"是**唯一通路**，不再有"同一个方法写两遍"的漂移隐患。
     * 端到端证据：`scripts/editor-mcp-plugin-tools.mjs` 在切掉 `aiTools` 后**仍然 5/5**
     *（`rotate_info` 由方法元数据暴露、调得通、禁用后消失）。见 `docs/EDITOR_AI_BRIDGE.md` §15。
     */
    readonly description?: string;

    /** 入参 JSON Schema（与 `AiToolContribution.inputSchema` 同形） */
    readonly inputSchema?: Record<string, unknown>;

    /** 处理器（与核心方法同签名） */
    readonly handler: (params: Record<string, unknown>) => unknown | Promise<unknown>;
}

/**
 * 属性面板的默认视图类名。
 *
 * 对应 `objectview.defaultBaseObjectViewClass` 等四个字段；
 * 用对象而不是四个平铺的可选字段，是为了在贡献表里能整体报告"谁定了默认视图"。
 */
export interface ObjectViewDefaults
{
    /** 基础类型（字符串/数字等）对象视图的默认控件 */
    readonly baseObjectView?: string;

    /** 对象视图的默认控件 */
    readonly objectView?: string;

    /** 属性视图的默认控件 */
    readonly objectAttributeView?: string;

    /** 属性块视图的默认控件 */
    readonly objectAttributeBlockView?: string;
}

/** 类型 → 控件的一条映射（`objectview.setDefaultTypeAttributeView`） */
export interface TypeAttributeViewContribution
{
    /**
     * 类型名。
     *
     * 两个来源共用这一张表：字段描述表里的 `control`（`number` / `Vector3` / `Enum` …）
     * 与人工配置里覆盖的 `type`。
     */
    readonly type: string;

    /** 控件 */
    readonly view: AttributeTypeDefinition;
}

/**
 * 属性面板（objectview）的配置贡献。
 *
 * 改造前这些东西写在 `src/configs/ObjectViewConfig.ts` 的**模块顶层**（20 多条
 * `setDefaultTypeAttributeView` 调用），import 该模块即产生副作用——issue #170 把它变成声明。
 *
 * 顺带解决了一个具体麻烦：配置文件因为"import 它要拉整个 feng3d"而**无法被单元测试直接 import**，
 * 于是有个用例只能对着源码文本做正则匹配（核对每个用到的控件种类都注册了）。
 * 变成纯数据后，那个用例可以直接 import 这份数据来核对。
 */
export interface ObjectViewContribution
{
    /** 默认视图类名 */
    readonly defaults?: ObjectViewDefaults;

    /** 类型 → 控件 */
    readonly typeAttributeViews?: readonly TypeAttributeViewContribution[];

    /** 字段描述表（由 `scripts/gen-objectview-schema.mjs` 从 TS 类型生成） */
    readonly dataTypeSchema?: DataTypeSchema;

    /** 人工配置（分组 / 显示名 / 取值范围 / 对象级视图） */
    readonly objectViewConfig?: ObjectViewConfigMap;
}

/**
 * 插件清单。
 *
 * 内置插件与外部插件**形态完全一致**——区别只是"跟着编辑器一起发"还是"单独安装"
 * （见 issue #169 的启用/禁用与 #171 的版本契约）。
 */
export interface EditorPluginManifest
{
    /** 插件 id（建议与包名一致，如 `@feng3d/editor-plugin-particle`） */
    readonly id: string;

    /** 显示名 */
    readonly name: string;

    /** 说明（一句话讲清这个插件提供什么） */
    readonly description?: string;

    /** 声明所依赖的编辑器 API 版本（issue #171） */
    readonly apiVersion?: string;

    /**
     * 装上但默认不启用（issue #169）。
     *
     * 省略即默认启用。用户显式开关过以后以用户为准——三种状态（清单默认 / 用户开关 / 已安装）
     * 的推导规则见 `plugins/state.ts` 的 `resolvePluginEnabled`。
     */
    readonly defaultEnabled?: boolean;

    /**
     * 必需插件：不允许被关掉。
     *
     * 用在"关掉就等于编辑器坏了"的插件上（如属性面板配置——关了检查器就没控件可用）。
     * 它对用户开关是**硬约束**（`setPluginEnabled` 会拒绝），不是建议。
     */
    readonly required?: boolean;

    /** 贡献点 */
    readonly contributes: PluginContributions;
}

/**
 * 把清单里的 loader 解析成组件。
 *
 * 视图来源是 loader，真正渲染要交给 `defineAsyncComponent`；这里只做类型收窄，
 * 让调用方不必到处写断言。
 *
 * @param loader 清单里声明的 loader
 * @returns 可直接交给 `defineAsyncComponent` 的 loader
 */
export function toViewComponent(loader: PanelViewLoader): () => Promise<{ default: Component }>
{
    return loader as () => Promise<{ default: Component }>;
}

/**
 * 插件层。
 *
 * 层序（issue #171，与 DSH 的「内置 < profile < home < --patch」同构）：**内置 < 插件 < 用户**。
 * 同一个贡献点 id 出现在多层时**上层赢**，并且覆盖关系要报出来（`overriddenBy`）；
 * 同一层内出现重复 id 仍然直接拒绝——那是两个插件在抢同一个位置，属于错误而不是配置。
 */
export type PluginLayer = 'builtin' | 'plugin' | 'user';

/** 层序：数字越大越上层 */
export const PLUGIN_LAYER_ORDER: Readonly<Record<PluginLayer, number>> = {
    builtin: 0,
    plugin: 1,
    user: 2,
};

/**
 * 同名贡献点的处理策略。
 *
 * - `reject`：同级冲突直接抛错；
 * - `layered`：**当前**的语义——内置 < 插件 < 用户，上层覆盖下层，且覆盖关系可查
 *   （`overriddenBy` / `overrides`）。
 *
 * 把它放进贡献表而不是只在文档里写一句，是为了让 dump 出来的结果**自描述当前语义**：
 * 调用方不必猜"这里看到的顺序是不是覆盖后的结果"。
 */
export type ContributionOverridePolicy = 'reject' | 'layered';

/** 某个贡献点的来源（"这东西是哪来的、是不是盖住了下面的"） */
export interface ContributionSource
{
    /** 来源插件的 id */
    readonly source: string;

    /** 来源插件所在的层 */
    readonly layer: PluginLayer;

    /**
     * 被这个贡献点**盖住**的下层来源（"谁被它顶掉了"）。
     *
     * 空数组表示没覆盖任何人（绝大多数情况）。非空时说明看到的是**上层版本**：
     * 想找原始定义或旧值，就去 `overriddenBy` 里列的那些插件。
     */
    readonly overriddenBy: readonly string[];
}

/**
 * 贡献表：把"这个编辑器上装了哪些插件、各自贡献了什么"摊平成可 dump 的数据。
 *
 * 为什么要它：插件一多，"界面上这个东西是哪来的、被谁覆盖了"必须能查，
 * 否则插件化只是把不可控从代码挪到了配置里（issue #168）。
 */
export interface PluginContributionTable
{
    /** 同名贡献点的处理策略（见 {@link ContributionOverridePolicy}） */
    readonly overridePolicy: ContributionOverridePolicy;

    /** 已注册插件及其贡献数量（**含被禁用的**——好把它们开回来） */
    readonly plugins: readonly {
        readonly id: string;
        /** 生效的显示名（用户 patch 改过时是改后的） */
        readonly name: string;
        /** 清单里写的显示名（patch 改过时两者不同，便于对照） */
        readonly manifestName: string;
        readonly description?: string;
        readonly apiVersion?: string;
        /** 所在层 */
        readonly layer: PluginLayer;
        /** 当前是否启用（已按 required / 用户开关 / patch / 清单默认解析） */
        readonly enabled: boolean;
        /** 是否必需插件（不可关） */
        readonly required: boolean;
        /** 清单声明的默认状态 */
        readonly defaultEnabled: boolean;
        /** 用户是否在设置面板里显式设过开关 */
        readonly userSwitch: boolean;
        /** 用户 patch 层是否设了启用状态 */
        readonly patchEnabled?: boolean;
        /** 用户 patch 层是否改了显示名 */
        readonly patchName?: string;
        readonly panels: number;
        readonly sceneOverlays: number;
        readonly logics: number;
        readonly typeAttributeViews: number;
        readonly bridgeMethods: number;
        readonly aiTools: number;
    }[];

    /** 面板贡献点（含来源插件与落位） */
    readonly panels: readonly (PanelContribution & ContributionSource)[];

    /** 场景浮层贡献点（含来源插件） */
    readonly sceneOverlays: readonly (SceneOverlayContribution & ContributionSource)[];

    /**
     * Logic 贡献点（含来源插件）。
     *
     * 只报**类型名与来源**，不报类本身：dump 出来要能直接读，
     * 而一个类序列化出来是一串压缩后的函数源码（见 `test/pluginTable.spec.ts` 的守门用例）。
     */
    readonly logics: readonly (ContributionSource & { readonly name: string })[];

    /**
     * 属性面板「类型 → 控件」的映射（含来源插件）。
     *
     * 这是"面板上那个下拉/颜色选择器是哪来的"的答案：控件的**注册**在
     * `registerObjectViewComponents()`（入口显式调用），而**类型到控件的指派**在这儿。
     */
    readonly typeAttributeViews: readonly (ContributionSource & {
        readonly type: string;
        readonly component: string;
    })[];

    /**
     * 桥接方法贡献点（含来源插件）。
     *
     * 只报名字、是否写通道，以及**方法自带的 AI 元数据**（#281 路径 B）——不报处理器
     * （函数，dump 出来没意义）。关掉插件后它的方法**不在**这个列表里，也不在桥接的方法表里。
     *
     * `description` / `inputSchema` 是**可选**的：不写就是"这个方法没打算给 AI 用"，
     * 照旧只在桥接方法表里存在。
     */
    readonly bridgeMethods: readonly (ContributionSource & {
        readonly name: string;
        readonly write: boolean;
        readonly description?: string;
        readonly inputSchema?: Record<string, unknown>;
    })[];

    /**
     * AI 工具贡献点（含来源插件；#281 路径 A）。
     *
     * MCP 侧在 `tools/list` 时现算它并与**静态基线**合并——于是"装一个插件，AI 立刻多一个工具"，
     * 而编辑器不在线时静态基线照常可用。
     *
     * **带完整定义**（`description` + `inputSchema`）：MCP 直接拿它当工具定义用。
     * 只报名字是不够的——那样 AI 看到的是一个"没有说明、参数未知"的工具
     * （端到端脚本 `editor-mcp-plugin-tools.mjs` 真的抓到过这个断链）。
     */
    readonly aiTools: readonly (ContributionSource & {
        readonly name: string;
        readonly method: string;
        readonly description: string;
        readonly inputSchema: Record<string, unknown>;
    })[];

    /**
     * 用户 patch 层（issue #171）的加载情况。
     *
     * `source` 说明这一层是从哪来的：`none`（没有）/ `file`（编辑器根目录的
     * `editor.patch.json`）/ `url`（`?patch=` 指定的地址）——**patch 不入库**，
     * 所以"当前到底有没有用户层"必须能一眼看到。
     */
    readonly userPatch: {
        /** 来源 */
        readonly source: 'none' | 'file' | 'url';

        /** 实际读取的地址（`source` 为 `none` 时是默认地址，便于排查"我放对地方了吗"） */
        readonly url: string;

        /** 是否成功应用 */
        readonly applied: boolean;

        /** 失败原因（`applied` 为 false 时给出） */
        readonly error?: string;

        /** 覆盖了哪些插件级设置（插件 id 列表） */
        readonly overriddenPlugins: readonly string[];

        /** 覆盖了哪些贡献点（形如 `panel:hierarchy`） */
        readonly overriddenContributions: readonly string[];
    };
}

