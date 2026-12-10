# `<feng3d-viewer>` 网页嵌入查看器

> 状态：**现行**。实现 issue #125（原 Gitee [I2BHXG](https://gitee.com/feng3d/feng3d/issues/I2BHXG)）的最小可用版本。
> 对标 `modelviewer.dev` / `google/model-viewer` 的「自定义元素 + 一行 HTML 标签」用法。

`<feng3d-viewer>` 是一个 Web Component：在任意 HTML 页面里放一个标签，就能用 feng3d 渲染一个
glTF / GLB 模型或一份 feng3d 场景 JSON。元素内部自建 `<canvas>` 与 `<feng3d-viewer>` 舞台
（背景 / 相机 / 方向光），按内容包围盒自动取景。

- 实现：`packages/addons/src/viewer/`（子路径 `@feng3d/addons/viewer`）
- 示例：`packages/feng3d/examples/src/viewer/ViewerTest.html`（加载仓库内已有的 `Horse.glb`）
- 测试：`packages/addons/test/feng3dViewer.spec.ts`

## 快速开始

```html
<script type="module">
    import { defineFeng3dViewer } from '@feng3d/addons/viewer';

    // 显式注册（R2：import 不偷偷改全局自定义元素注册表）
    defineFeng3dViewer();
</script>

<feng3d-viewer
    src="/Horse.glb"
    width="800"
    height="600"
    auto-rotate
></feng3d-viewer>
```

> 本仓子包是**源码发布**（`main` / `exports` 直接指向 `.ts`），所以「任意网页」需要一个能处理
> TypeScript 的打包器（Vite / esbuild / webpack 均可），不能像已编译的 UMD 那样直接 `<script src>`。
> 仓库内示例走 `packages/feng3d/examples` 的 Vite dev server。

## 属性

| 属性 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `src` | string | 无（必填） | 场景 JSON / `.glb` / `.gltf` 的 URL。相对地址按当前页面解析 |
| `width` | number（CSS 像素） | `300` | 宿主宽度；同时写成元素内联 `style.width` |
| `height` | number（CSS 像素） | `300` | 宿主高度；同时写成元素内联 `style.height` |
| `auto-rotate` | boolean | `false` | 内容绕 Y 轴自动旋转。存在即开启；显式写 `"false"` / `"0"` / `"off"` / `"no"` 关闭 |

尺寸解析用 `parseFloat`，因此 `"640"` 与 `"640px"` 等价；非有限数或 `<= 0` 回退默认值。
`width` / `height` 变化只重设尺寸、不重新加载资源；`src` / `auto-rotate` 变化会重新加载。

## 事件

元素会在自身派发三个冒泡（`composed: true`）的 `CustomEvent`：

| 事件 | `detail` | 时机 |
|---|---|---|
| `feng3d-viewer-load` | `{ src }` | 开始加载 `src` 时 |
| `feng3d-viewer-ready` | `{ scene, source }` | 场景装配完成（首帧渲染循环已注册） |
| `feng3d-viewer-error` | `{ error }` | 网络失败、HTTP 非 2xx、内容非法、WebGPU 初始化失败等 |

```js
const viewer = document.querySelector('feng3d-viewer');

viewer.addEventListener('feng3d-viewer-ready', (event) => {
    console.log('场景已就绪', event.detail.source.kind);
});

viewer.addEventListener('feng3d-viewer-error', (event) => {
    console.error('加载失败', event.detail.error);
});
```

## 方法与只读属性

| 成员 | 说明 |
|---|---|
| `viewer.reload()` | 重新加载当前 `src`（服务端内容更新后可用） |
| `viewer.dispose()` | 立即释放帧回调 / WebGPU 设备 / 场景树；幂等；`disconnectedCallback` 会自动调用 |
| `viewer.scene` | 当前场景装配结果（`ViewerSceneLogic \| null`），含 `view` / `viewLogic` / `camera` / `rotator` |

元素断开文档（`disconnectedCallback`）时自动释放；重新插入文档会重新加载。

## `src` 的三种来源

按 URL 后缀与内容**事实**双重判定：

| 来源 | 判定 | 处理 |
|---|---|---|
| `.glb` / `.gltf` | URL 路径后缀 | `@feng3d/addons` 的 `loadGLTFWithExternalBuffersFromUrl`（自动取回外部 buffer） |
| `.json` 且含 `asset.version` | JSON 内容 | 按 glTF 文档解析（只支持自包含 / data URI，**不取外部 buffer**） |
| 其它 JSON | 内容 | `serialization.deserialize` 还原成 `Object3D` 场景树 |

场景 JSON 的根必须是 `__type__: 'Object3D'`；否则抛「不是有效的 feng3d 场景或 glTF 模型」。
`.f.scene.json` 与普通 `.json` 都走后两条。

## 渲染行为（最小版本）

- 舞台根自动带 `Scene`（深灰背景 + 环境光）、一盏白色方向光（`intensity: 3`）、一台透视相机（fov 45）。
- **自动取景**：读内容的世界包围盒，最长边 / 2 / tan(fov/2) × 1.4 作为相机距离，`lookAt` 包围盒中心。
  空场景退化为半径 1、中心原点。
- **auto-rotate**：内容挂到 `feng3d-viewer-rotator` 节点下，每帧 `rotation.y += interval * 0.0005`
  （约 28.6°/秒）；相机不旋转。
- 帧循环默认走全局 `ticker`，每帧调用 `webgpu.submit(viewLogic.submit)`；`dispose()` 注销该回调。

## 边界（本版本不做）

- **没有交互控制器**（ OrbitControls / 第一人称等）——要交互请拿 `viewer.scene.view` 自行接。
- **不自动播放动画**：glTF 的 `animationClips` 已由加载器解析，挂 `Animation` 需调用方自行处理。
- **方向光默认不投影**（未开 `shadowType`），只做基础光照。
- `.json` 形式的 glTF 不取外部 `.bin` / 贴图；要这种形态请给 `.gltf` 后缀。
- `width` / `height` 会写成内联样式，页面 CSS 若需要覆盖请用 `!important` 或改为运行时设尺寸。

## 验收与门禁

```bash
# 单元测试（注册 / 属性解析 / 场景装配 / 销毁释放 / src 分流）
npx vitest run packages/addons/test/feng3dViewer.spec.ts

# 示例入口可解析（新增 html 会被它扫到）
node scripts/check-examples-imports.mjs

# 类型 / 依赖方向 / R2 副作用 / R3 纯数据 等
npm run types --workspace @feng3d/addons
node scripts/check-layer-direction.mjs
node scripts/check-module-side-effects.mjs --strict
node scripts/check-toplevel-new.mjs
node scripts/check-imperative-construction.mjs
```

可视化验收用 headless Playwright 打开示例页并截图；截图只放 `tmp/`，不入库（见根 `AGENTS.md` §14）。
