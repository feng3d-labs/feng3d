# 示例浏览（issue #42 阶段 1）

编辑器里新增的「示例」面板（插件 `@feng3d/editor-plugin-examples`，落位 `project` / order 3），
把引擎示例做成**可发现**的入口：按分类列出示例、支持搜索过滤，点击条目在新标签打开示例页。

阶段 1 只做「浏览 + 打开外链」。**把示例场景直接作为编辑器场景加载**是后续阶段，见文末。

## 清单来源

编辑器不直接读示例源码目录——它部署在独立静态子站（`/preview/editor/`），运行时只能通过网络取数据。
清单由拥有源码的示例包生成：

1. `packages/feng3d/examples/vite.config.ts` 里的 `examplesManifestPlugin` 扫描
   `src/**/*.html`（与 `build.rollupOptions.input` 同一份入口表）；
2. 按 `src/<分类>/<文件>.html` 生成 `files.json`，写到构建产物根目录，
   Pages 上即 `/preview/engine/files.json`；
3. **dev** 模式下同一插件用中间件在 `/files.json` 按请求现扫现出，改完示例目录刷新即可看到新条目。

`files.json` 格式（规范格式）：

```json
{
  "version": 1,
  "categories": [
    {
      "name": "base",
      "items": [{ "name": "Container3DTest", "path": "src/base/Container3DTest.html" }]
    }
  ]
}
```

解析实现同时兼容示例站旧格式 `{ "base": ["Container3DTest", "SkyBoxTest"] }`
（路径按 `src/<分类>/<名字>.html` 推导）。解析、过滤、URL 拼装的纯逻辑在
`packages/editor/src/examples/examplesManifest.ts`，单测见 `packages/editor/test/examplesBrowser.spec.ts`。

## base URL 配置

面板顶部有 base URL 输入框，「应用」后立即重载清单并写入 `localStorage`
（键 `feng3d.editor.examplesBase`）。解析优先级（`resolveExamplesBase`）：

1. 查询串 `?examplesBase=…`——适合分享带临时环境的链接；
2. 已持久化的值（面板里点过「应用」）；
3. 按当前页面路径推导——编辑器与示例是同一站点的兄弟目录：
   `/preview/editor/` → `/preview/engine/`，PR 预览
   `/preview/pr-<号>/editor/` → `/preview/pr-<号>/engine/`；
4. 兜底 `/preview/engine/`（`DEFAULT_EXAMPLES_BASE`）。

base 允许绝对 URL、绝对路径或相对路径；相对 base 会保持相对形式交给浏览器解析，
所以部署形不需要知道站点根。

**本地开发**：

```bash
# 1. 示例 dev server 换一个端口（默认也是 3000，会与编辑器冲突）
npm run dev --workspace feng3d-examples -- --port 3001

# 2. 编辑器照常启动
npm run dev --workspace feng3d-editor

# 3. 打开编辑器并设置示例地址（或直接用 ?examplesBase= 打开，避免改到持久化设置）
#    http://localhost:3000/?examplesBase=http://localhost:3001/
```

## 界面行为

- 搜索框按**分类名 / 条目名 / 路径**过滤，大小写不敏感；命中分类名时保留该分类全部条目；
- 计数紧随过滤结果：无筛选显示「共 N 个示例」，筛选时显示「筛选后 M 个 / 共 N 个」
  （`M` 为命中数、`N` 为清单总数），清空关键字后恢复「共 N 个」；
- 清单为空、加载失败、过滤无结果分别给出不同提示；加载失败时**原样显示错误**（带清单 URL 与 HTTP 状态码），
  不用空列表冒充「没有示例」；
- 点击条目在新标签（`target="_blank" rel="noopener noreferrer"`）打开 `base + 条目 path`。

## 后续阶段（未实现）

阶段 2 的目标是**把示例场景直接作为编辑器场景加载**，而不是打开外链：

- 示例源码目前是命令式入口（`src/<分类>/<Xxx>.ts` 里 `new WebGPU()` / 直接操作场景），
  需要先约定可序列化的场景描述（纯数据 + `__type__`，见根 `AGENTS.md` §2），
  编辑器按清单里的场景入口反序列化到当前视图；
- 需要处理示例专属资源（着色器、贴图、模型）的加载基路径与缓存；
- 届时 `files.json` 可扩展条目字段（如 `scene`、`tags`），面板的「打开方式」按字段选择
  「加载到编辑器」还是「新标签打开源码页」。

## 验收

- 单测：`npm run test --workspace feng3d-editor`（清单解析 / 过滤 / 相对与绝对 base / 空与异常清单）；
- 构建产物：`packages/feng3d/examples` 构建后根目录应有 `files.json`；
- 面板接线：`packages/editor/test/examplesBrowser.spec.ts` 断言面板出现在 `project` 座位、可单独开关、
  i18n 中英文标签都存在。
