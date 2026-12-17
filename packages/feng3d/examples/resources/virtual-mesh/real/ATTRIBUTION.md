# DamagedHelmet 素材署名与许可（真实 PBR 小样）

- 素材：Khronos glTF Sample Assets — `Models/DamagedHelmet`
- 来源：<https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/DamagedHelmet>
- 许可（上游 `LICENSE.md` 原文见同目录 `LICENSE.md`，元数据见 `metadata.json`）：
  - 模型本体文件：**CC-BY-4.0**（Creative Commons Attribution 4.0 International）
  - 上游 `LICENSE.md` 同时列出早期版本许可 **CC-BY-NC-4.0**（Creative Commons Attribution Non Commercial 4.0 International）
  - 署名：`ctxwing`（Rebuild and conversion to glTF，2018）；`theblueturtle_`（Earlier version of model，2016）
- 本仓入库范围（核心冲刺 C）：仅 `1k/avif/` 下 4 个 AVIF 1K 小样文件（baseColor / normal / orm / emissive，合计 335,284 B）与本目录许可/署名文本；
  2K 与 PNG/VTC1 为本地生成/放置（`.gitignore` 忽略，不入库）。`normal.avif` 为 BT.709 Cb-null 2 通道编码
  （B = (0.2126·R + 0.7152·G) / 0.9278，运行时按 XY 重建 Z）。
- 使用限制：再分发或公开展示时请保留本署名与许可文本；如不接受上游 CC-BY-NC-4.0 的早期版本条款，可移除本目录小样，
  示例 `assetmat=auto` 会自动回退到随仓库的 MIT 程序化 VTC1 材质（不依赖本素材）。
- 本仓的加载器/着色器/离线工具/文档为 feng3d 原创（MIT），未复制 webgpu-virtual-mesh 的代码或素材。
