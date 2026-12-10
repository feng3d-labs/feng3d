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

## 从旧模板迁移

旧版本编辑器创建的项目把引擎快照放在 `libs/`、再用 `tsc` 的 `outFile` 合并出 `project.js`。
本模板不再加载它们；**打开旧项目时编辑器不会自动迁移**，菜单「升级项目」只重写模板文件，
且跳过 `package.json` / `package-lock.json` / `vite.config.js` / `feng3d.project.json` 等
用户所有物，也不会删除旧文件。迁移一次的做法：

1. 先提交或备份项目；
2. 让「升级项目」补出缺失的模板文件（或从新建项目里复制）：`vite.config.js`、
   `feng3d.project.json`、`public/resource.json`、`.gitignore`；已有的 `package.json` 需手动
   合并依赖与 `dev` / `build` / `preview` 脚本；
3. 用本模板的 `app.js` 替换旧入口；旧 `project.js` 不再被加载，自定义脚本要在 `app.js` 里
   显式 `import`，并按当前 feng3d API 重写；
4. `tsconfig.json` 去掉 `outFile` 与 `files`，改成 `noEmit: true` +
   `include: ["app.js", "scripts/**/*.ts"]`；
5. `index.html` 只保留 `<canvas id="webgpu">` 与 `<script type="module" src="/app.js">`，
   删掉 `libs/feng3d.js` 的 script 标签；
6. 旧场景若还是 `__class__` 格式，先用仓库的 `scripts/migrate-scene-json.mjs` 转成
   `__type__` 纯数据并放进 `scenes/`；
7. 删除 `libs/`（`feng3d.js` / `feng3d.d.ts`，若项目用过物理能力还有 `cannon.js` /
   `cannon-plugin.js`）与 `project.js`；
8. `npm install && npm run build`，再 `npm run dev`，按「运行入口」一节检查
   `window.__RUN_PREVIEW__`。

## 依赖版本

`package.json` 固定了模板验证过的依赖范围（当前 `feng3d@^0.9.2`、`@feng3d/webgpu@^0.6.2`、
`vite@^7.3.8`），`package-lock.json` 会随新项目一起写出。引擎发布新版本后，模板不会自动更新，
项目依赖也不会被编辑器自动改写——升级项目自己的依赖用：

```bash
npm install feng3d@latest @feng3d/webgpu@latest
npm run build
npm run dev
```

需要锁在兼容窗口时，把 `@latest` 换成具体版本号。升级后按「运行入口」一节检查
`window.__RUN_PREVIEW__`（`objects > 0`；有 WebGPU 时 `started === true`）。

模板自身的依赖升级由维护者改 `package.json` 并用 `npm install --package-lock-only` 重锁
`package-lock.json`，再跑仓库的 `node scripts/editor-template-runtime-smoke.mjs <项目目录>`。
**模板运行冒烟不进常规 CI，发布前手动执行**。

## 与编辑器的边界

- 项目可脱离编辑器独立运行：安装依赖后，`npm run dev` / `npm run build` 不依赖编辑器宿主。
- 编辑器宿主只负责文件操作和调用项目自己的 `npm run build`；它不硬编码 Vite。
- 纯前端静态部署没有 Node 宿主时，编辑器本身不能打开本地项目目录，但已经构建好的项目产物
  仍可作为普通静态站点运行。
- 无 GPU 的 CI 只验证模块加载与场景对象数，不把像素结果当作模板门禁。
- 仓库级可选运行冒烟（需先完成本项目的 `npm install && npm run build`）：
  `node scripts/editor-template-runtime-smoke.mjs <项目目录>`。
