# feng3d 项目

这是编辑器新建项目时写出的标准 npm 工程。项目不携带引擎快照，`feng3d` 与
`@feng3d/webgpu` 都来自 `package.json`；Vite 负责开发服务器和生产构建。

## 环境要求

- Node.js 20.19 或更高版本
- 支持 WebGPU 的浏览器

## 安装依赖

新建项目时编辑器只写骨架，**不会自动执行联网安装**。首次构建或开发前，在项目根目录运行：

```bash
npm install
```

离线机器可以使用已有的 npm 缓存、私有 registry 或内部镜像；依赖安装失败时应先解决网络 /
registry，而不是改回全局脚本快照。

## 开发与构建

```bash
npm run dev
npm run build
npm run preview
```

构建输出在 `dist/`，`node_modules/` 与 `dist/` 都不应提交到版本库。

## 运行入口

`app.js` 通过 ESM 导入 npm 依赖，读取 `scenes/default.scene.json`，再把场景作为纯数据交给
`logic(view)`。可以用查询参数切换场景：

```text
http://127.0.0.1:5173/?scene=scenes/my.scene.json
```

运行状态挂在 `window.__RUN_PREVIEW__`：`objects` 表示场景已读到的对象数，`started` 表示
WebGPU 已初始化并进入提交循环。没有 GPU adapter 的环境会保留对象数并给出 `error`；这可区分
“模板模块 / 场景读取失败”和“机器本身没有 WebGPU”。

## 与编辑器的边界

- 项目可脱离编辑器独立运行：安装依赖后，`npm run dev` / `npm run build` 不依赖编辑器宿主。
- 编辑器宿主只负责文件操作和调用项目自己的 `npm run build`；它不硬编码 Vite。
- 纯前端静态部署没有 Node 宿主时，编辑器本身不能打开本地项目目录，但已经构建好的项目产物
  仍可作为普通静态站点运行。
- 无 GPU 的 CI 只验证模块加载与场景对象数，不把像素结果当作模板门禁。
- 仓库级可选运行冒烟（需先完成本项目的 `npm install && npm run build`）：
  `node scripts/editor-template-runtime-smoke.mjs <项目目录>`。
