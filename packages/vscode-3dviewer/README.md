# feng3d VS Code 3D Viewer

在 VS Code 中直接预览本地 `.gltf` / `.glb` 模型。扩展使用 feng3d 的 `GLTFLoader` 与 WebGPU 渲染器，资产与脚本均由扩展本地提供，不依赖 CDN。

## 安装

阶段 1 是仓库内私有扩展包，不在 VS Code Marketplace 发布。请在仓库根目录执行：

```bash
npm install
npm run build --workspace @feng3d/vscode-3dviewer
```

然后用 VS Code 打开本仓库，按 `F5` 使用 `.vscode/launch.json` 的扩展开发宿主配置；或在扩展开发宿主中安装 `packages/vscode-3dviewer` 的 VSIX。

运行环境需要：

- VS Code 1.90 或更高版本；
- 支持 WebGPU 的 Chromium 内核（VS Code 桌面版需在可用显卡/驱动环境中运行）；
- 通过 `file` URI 访问的本地 `.gltf` / `.glb` 文件。

## 使用

1. 在资源管理器中右键 `.gltf` / `.glb` 文件，选择「在 3D 预览中打开」。
2. 也可以在已打开模型文件时，通过命令面板执行「feng3d: 在 3D 预览中打开」。
3. 左键拖动旋转，滚轮缩放，右键拖动平移。
4. 点击「重置视角」按模型包围盒重新取景。

阶段 1 每次只保留一个预览面板，打开新模型会关闭旧面板，避免多个 WebGPU 设备同时占用显存。

## 安全边界

- Webview 只启用脚本，不启用 Node.js 集成；扩展 API 不存在 `nodeIntegration` 开关，默认即关闭。
- 模型、外部 `.bin`、纹理和 Webview 脚本均通过 `webview.asWebviewUri` 转为 Webview URI。
- `localResourceRoots` 只包含扩展目录、工作区目录与当前模型目录，不放开整盘。
- CSP 为 `default-src 'none'`，脚本只允许本次随机 nonce，禁止 `unsafe-eval`、命令 URI、iframe 与任意网络源。

## 当前限制

- 仅支持 `.gltf` / `.glb`；`.obj`、`.ply`、`.fbx` 等加载器尚未接入。
- glTF 动画数据会被加载器解析，但阶段 1 不播放动画。
- 材质编辑、选择拾取、灯光编辑与 MCP 联动尚未提供。
- 无 WebGPU 设备、驱动被禁用或 Webview 沙箱不支持 WebGPU 时，面板会显示错误信息。

## 开发与验证

```bash
npm run test --workspace @feng3d/vscode-3dviewer
npm run types --workspace @feng3d/vscode-3dviewer
npm run build --workspace @feng3d/vscode-3dviewer
```

纯逻辑测试位于 `test/`，覆盖文件类型判断、命令参数解析、HTML 生成与 CSP；扩展命令测试使用 `vscode` mock，不启动真实 VS Code。

## 阶段 2

- 动画播放、时间轴、动画片段切换；
- 材质查看与编辑、环境光/方向光控制；
- MCP 联动：让 agent 打开模型、切换视角、截帧并读取预览状态；
- 多面板、模型热重载、远程 URI 白名单与性能统计。
