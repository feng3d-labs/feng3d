import type { EditorPluginManifest } from './types';

/**
 * 内置插件清单：**主界面面板**（一个面板一个插件，issue #180）。
 *
 * ## 为什么拆开
 *
 * 拆分前五个面板挤在一个 `@feng3d/editor-plugin-core-panels` 里，于是 #169 的启用/禁用
 * 在最需要它的地方反而不成立：想关掉控制台，就得连层级树一起关掉。
 * 而"面板"恰恰是最直观的**功能单位**——一个插件应当对应一个用户可以独立取舍的功能。
 *
 * ## 落位与顺序保持拆分前不变
 *
 * | 面板 | 落位 | order |
 * |---|---|---|
 * | 层级 | `hierarchy`（左栏独占） | 0 |
 * | 场景 | `main`（右栏上方） | 0 |
 * | 资源管理器 | `project`（下方左） | 0 |
 * | 控制台 | `project`（下方右） | 1 |
 * | 属性面板 | `bottom`（右下） | 0 |
 * | 动画面板 | `bottom`（右下，检查器之后的标签） | 1 |
 * | 地形面板 | `bottom`（右下，动画面板之后的标签） | 2 |
 *
 * `project` 落位上有两个面板，靠 `order` 定先后（资源管理器 0、控制台 1）——
 * 换插件不改变顺序，因为顺序是 `order` 决定的，不是插件登记顺序。
 *
 * ## 名字与视图
 *
 * 视图一律 `() => import('...')`（清单纯数据、视图按需加载）。
 * 面板的**显示名**（`labelKey`）仍由 i18n 决定，这里的 `name` 只是插件在设置面板里的名字。
 */

/** 层级面板：场景对象的树 */
export const HIERARCHY_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-hierarchy',
    name: '层级面板',
    description: '场景对象的层级树：选择 / 拖拽 / 右键菜单',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'hierarchy',
                labelKey: 'panels.hierarchy',
                view: () => import('../vue-app/views/HierarchyView.vue'),
                placement: 'hierarchy',
                order: 0,
            },
        ],
    },
};

/** 场景面板：3D 视口本身（工具栏、相机、浮层都托管在它里面） */
export const SCENE_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-scene',
    name: '场景面板',
    description: '3D 视口：渲染、相机导航工具栏、拖拽与拾取',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'scene',
                labelKey: 'panels.scene',
                view: () => import('../vue-app/views/SceneView.vue'),
                placement: 'main',
                order: 0,
            },
        ],
    },
};

/** 资源管理器：项目资源树与资源操作 */
export const PROJECT_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-project',
    name: '资源管理器',
    description: '项目资源树（Assets）：资源浏览 / 新建 / 导入导出',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'project',
                labelKey: 'panels.project',
                view: () => import('../vue-app/views/ProjectView.vue'),
                placement: 'project',
                order: 0,
            },
        ],
    },
};

/** 控制台：编辑器日志缓冲 */
export const CONSOLE_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-console',
    name: '控制台',
    description: '编辑器日志（与 AI 桥接的 log.tail 读的是同一份缓冲）',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'console',
                labelKey: 'panels.console',
                view: () => import('../vue-app/views/ConsoleView.vue'),
                placement: 'project',
                order: 1,
            },
        ],
    },
};

/**
 * 动画面板：`Animation` 组件的播放控制、片段切换与属性 clip 列表（issue #44）。
 *
 * 视图 `AnimationView.vue` 早就写好了，但一直没有接线（全仓只有 `CommonConfig.ts` 的一行
 * 注释提到它）。这里把它变成一个普通的面板插件：落位 `bottom`、order 1（排在检查器右边），
 * 于是它同时出现在标签区的 `+` 菜单与默认标签里，也能像其它面板一样单独启用/禁用。
 *
 * **选中联动**：视图自己用 `useSelectionSync` 跟随选中；另外声明
 * `openOnSelectionComponent: 'Animation'`——选中含 `Animation` 组件的对象时，
 * 由 `MainLayout.vue` 按这条纯数据规则自动打开本面板（核心不认识"动画"这个概念）。
 */
export const ANIMATION_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-animation',
    name: '动画面板',
    description: '动画编辑器：播放控制、动画片段与属性 clip 列表',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'animation',
                labelKey: 'panels.animation',
                view: () => import('../vue-app/views/AnimationView.vue'),
                placement: 'bottom',
                order: 1,
                icon: 'mdi:animation',
                openOnSelectionComponent: 'Animation',
            },
        ],
    },
};

/**
 * 地形面板：抬升 / 绘制高度、平滑、绘制纹理与笔刷选择（issue #8）。
 *
 * `TerrainView.vue` 已实现完整工具 UI，但此前没有任何清单引用它。这里按普通面板插件接线，
 * 并在选中含 `Terrain` 组件的对象时自动打开；视图本身仍可独立开关与关闭。
 */
export const TERRAIN_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-terrain',
    name: '地形面板',
    description: '地形编辑：抬升/绘制高度、平滑、绘制纹理与笔刷选择',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'terrain',
                labelKey: 'panels.terrain',
                view: () => import('../vue-app/components/TerrainView.vue'),
                placement: 'bottom',
                order: 2,
                icon: 'mdi:landscape',
                openOnSelectionComponent: 'Terrain',
            },
        ],
    },
};

/** 属性面板（检查器）：选中对象的属性编辑 */
export const INSPECTOR_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-inspector',
    name: '属性面板',
    description: '检查器：选中对象的属性编辑（字段清单来自属性控件映射插件）',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'inspector',
                labelKey: 'panels.inspector',
                view: () => import('../vue-app/views/InspectorView.vue'),
                placement: 'bottom',
                order: 0,
            },
        ],
    },
};

/** 宿主面板：项目文件与构建（走 `host.*` 宿主方法，与 CLI / MCP 同一条协议） */
export const HOST_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-host',
    name: '宿主',
    description: '宿主侧的项目文件与构建：调 `host.workspace.*` / `host.build.*`，构建输出实时推来',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'host',
                labelKey: 'panels.host',
                view: () => import('../vue-app/views/HostView.vue'),
                placement: 'project',
                order: 2,
            },
        ],
    },
};

/**
 * 示例浏览面板（issue #42 阶段 1）：把引擎示例接进编辑器做成**可发现**的入口。
 *
 * 它只做「浏览 + 打开」：读取示例站构建产物里的 `files.json`（由
 * `packages/feng3d/examples/vite.config.ts` 按源码目录生成），按分类列出条目，
 * 点击在新标签打开示例页。**阶段 2** 才是把示例场景直接作为编辑器场景加载，
 * 不再打开外链（见 `docs/EXAMPLES_BROWSER.md`）。
 *
 * 落位放在 `project`（资源管理器 / 控制台 / 宿主之后）：它属于「找东西」的一类，
 * 与场景、检查器不是同一工作流。
 */
export const EXAMPLES_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-examples',
    name: '示例浏览',
    description: '引擎示例浏览：按分类检索示例，点击在新标签打开示例页',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'examples',
                labelKey: 'panels.examples',
                view: () => import('../vue-app/views/ExamplesView.vue'),
                placement: 'project',
                order: 3,
                icon: 'mdi:book-open-variant',
            },
        ],
    },
};

/**
 * 虚拟几何面板（M2 #1062 Phase A）：虚拟几何资产导入/预览、参数与调试开关、
 * 簇/LOD/显存/流式状态，以及「挂载 VirtualMeshRenderer 组件到场景」。
 *
 * 选中含 `VirtualMeshRenderer` 组件的对象时由清单规则自动打开并同步参数；
 * 视图按需加载（`() => import(...)`），不影响编辑器启动。
 */
export const VIRTUAL_MESH_PLUGIN: EditorPluginManifest = {
    id: '@feng3d/editor-plugin-virtual-mesh',
    name: '虚拟几何面板',
    description: '虚拟几何资产导入/预览、参数与调试开关、簇/LOD/显存/流式状态、挂载场景组件',
    apiVersion: '^1.0.0',
    contributes: {
        panels: [
            {
                id: 'virtualMesh',
                labelKey: 'panels.virtualMesh',
                view: () => import('../vue-app/views/VirtualMeshView.vue'),
                placement: 'bottom',
                order: 3,
                icon: 'mdi:vector-triangle',
                openOnSelectionComponent: 'VirtualMeshRenderer',
            },
        ],
    },
};

/** 全部面板插件（顺序即设置面板里的展示顺序，不影响布局——布局由 placement / order 决定） */
export const PANEL_PLUGINS: readonly EditorPluginManifest[] = [
    HIERARCHY_PLUGIN,
    SCENE_PLUGIN,
    PROJECT_PLUGIN,
    CONSOLE_PLUGIN,
    INSPECTOR_PLUGIN,
    ANIMATION_PLUGIN,
    TERRAIN_PLUGIN,
    VIRTUAL_MESH_PLUGIN,
    HOST_PLUGIN,
    EXAMPLES_PLUGIN,
];
