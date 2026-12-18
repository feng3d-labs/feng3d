# Basis Universal transcoder（KTX2 / Basis 贴图转码）

本目录的 `basis_transcoder.js` + `basis_transcoder.wasm` 用于把 glTF 的 `KHR_texture_basisu` /
`.ktx2` 贴图转码为 RGBA8（再交给 feng3d 现有 `Texture` 路径上传），由示例页
`src/renderer/VirtualMeshImportDemo.html` 与 `@feng3d/addons` 的 `GLTFLoader` 使用。

- 来源：Basis Universal transcoder（Apache-2.0），经 three.js r160
  `examples/jsm/libs/basis/basis_transcoder.js` / `.wasm` 分发：
  <https://github.com/mrdoob/three.js/tree/r160/examples/jsm/libs/basis>
- 上游项目：<https://github.com/BinomialLLC/basis_universal>（Khronos KTX2/Basis 转码器）
- 许可证：Apache License 2.0（仓库根 [`LICENSE-APACHE-2.0`](../../../../../LICENSE-APACHE-2.0) 为全文副本）
- 文件校验（sha256）：
  - `basis_transcoder.js`（62,337 B）：`48a0ef319a28bf0224ee88ded34f74eaf97c175bba9eb18b47fb9720510ad6c4`
  - `basis_transcoder.wasm`（499,935 B）：`79ae97d781e10a566659c689b7bb1de91726453f55f9f5e3bcc07a4e3904070f`
- 使用限制（MVP）：只转 mip0/layer0/face0 为 RGBA8；未做 BC/ETC/ASTC 直传（StandardMaterial 走
  RGBA8 上传；VM 的 VTC1 路径另有 BC 直传）；`KTX2Transcoder.ts` 说明配置方式（`jsUrl`/`wasmUrl`
  或注入 `basisFactory` + `wasmBinary`）。
