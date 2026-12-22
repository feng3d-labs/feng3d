# PR #1118 证据说明（avif-direct-r5；最终 head `c5831a4e8634da69f6ab276bd433d3f1696f3e6a` 干净树）

- 生成时间：2026-12-22T11:55:15.075Z；Node v20.19.0 / win32 x64；浏览器 Chrome 159.0.8154.60 headless；视口 1440×840 DPR=1
- 绑定 head：`c5831a4e8634da69f6ab276bd433d3f1696f3e6a`；`workingTreeDirty=false`（两份 browser report 与 quant-report 的 meta 一致）；两份 browser report 均 `allZeroErrors=true`
- pinned 证据：`pr-screenshots@feng3d-labs/feng3d@b7e2d41/avif-direct-r5/`（7 位短 SHA `b7e2d41` 在 `feng3d-labs/feng3d` 唯一解析最终证据 commit；完整 40 位 SHA 与全部 14 文件 bytes/SHA 见 PR 正文证据表与 `manifest.json`；raw 前缀 `https://raw.githubusercontent.com/feng3d-labs/feng3d/b7e2d41/avif-direct-r5/`）
- 世界：AVIF 直存 `avif.vwp1` 365936 B sha256 `4000917451bee0c937626db31ec8d1b175b0c799e4ca049760171984719dac4d`；VTC1+VTCM 参考 `vtc1-ref.vwp1` 4924064 B sha256 `8893aa59c79cc83003a252b1bbbffd2fda33c5ad07261eee6d21ae1bf7b56491`（贴图 3670272 + VTCM 1223592 = 4893864 B）；同资产 24,325 B/同材质/同实例
- 同相机 A/B（同一脚本 `scripts/verify-virtual-mesh-vtcm-avifbc.mjs`、同查询 `?bc=1&texdec=main`、static/streaming/auto 三用例、autoRotate=false、隐藏 HUD）：AVIF 截图 `browser-avif-world-vtcm-pregen-static.png` 452343 B sha256 `1a164bf95f9d2ddd6102ac4ba41fb1c9760a0b79c2fcbb64cd93c8a69c547a0d`（非背景 17.62%，平均亮度 22.32）；VTC1 参考截图 `browser-vtc1-ref-world-vtcm-pregen-static.png` 462653 B sha256 `1a07e2f7fb96d21d6af644159106023c0125abc98a45ddd4e78cfb4186a4dd8a`（非背景 17.63%，平均亮度 22.53）
- 像素差（逐像素 RGB 最大通道绝对差 0..255）：mean **2.0049** / p95 **4** / p99 126 / max **162** / PSNR **30.088 dB** / >32 占 1.168%；阈值 mean≤4/p95≤8/PSNR≥28 dB/>32≤2% 全通过（pass=true）；偏差来自浏览器 AVIF 解码 RGBA8 直存 vs 离线 BC1/BC5/BC4x3 有损重编码与 VTCM mip 生成，非几何/相机/材质/光照差异
- 统计口径：AVIF 流式两用例 `textureDecodeSource='main'`、`textureAvifDirectCount=4/Requests=4/Bytes=335,284/Failures=0`、`textureAvifDirectDecodeMs=textureMainThreadDecodeMs` 见 `quant-report.json`；`mainThreadBlockMs=0` 仅为 VTC1 mip Worker 指标、不代表 AVIF 解码零耗时
- 限制：运行时使用 `createImageBitmap` + Canvas2D（未用 ImageDecoder，可后续优化）；AVIF 解码 RGBA8 上传 GPU 完整 mip 约 22,369,616 B vs BC 直传 4,893,448 B（4.57×）；`gpuDirectChannels/gpuBytes` 只统计压缩直传，AVIF RGBA8 路径为 0 不计入
- 复跑：在最终 head 干净树执行 `node tools/vgm-offline/avif-set-to-vtc1.mjs --in packages/feng3d/examples/resources/virtual-mesh/real/1k/avif --out tmp/avif-direct-r5/vtc1-ref-vtc1 --jsquash tmp/avif-toolchain/node_modules/@jsquash/avif --with-mip-cache --base-spec tmp/avif-direct-r5/ref-base.spec.json --spec-out tmp/avif-direct-r5/vtc1-ref.spec.json --json tmp/avif-direct-r5/vtc1-ref-avif-report.json`、`node tools/vgm-offline/pack-vwp1.mjs --spec tmp/avif-direct-r5/avif.spec.json --out tmp/avif-direct-r5/avif.vwp1 --verify --manifest tmp/avif-direct-r5/avif-manifest.json --stats tmp/avif-direct-r5/avif-world-stats.json`、`node tools/vgm-offline/pack-vwp1.mjs --spec tmp/avif-direct-r5/vtc1-ref.spec.json --out tmp/avif-direct-r5/vtc1-ref.vwp1 --verify --manifest tmp/avif-direct-r5/vtc1-ref-manifest.json --stats tmp/avif-direct-r5/vtc1-ref-world-stats.json`、`node scripts/verify-virtual-mesh-vtcm-avifbc.mjs --world tmp/avif-direct-r5/avif.vwp1 --out tmp/avif-direct-r5/browser-avif`、`node scripts/verify-virtual-mesh-vtcm-avifbc.mjs --world tmp/avif-direct-r5/vtc1-ref.vwp1 --out tmp/avif-direct-r5/browser-vtc1-ref`、`node ops/tmp/avif-r5/scripts/collect-evidence-r5.mjs`

## 文件（12 证据产物；README.md / manifest.json 自身 bytes/SHA 见 PR 正文表）

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| quant-report.json | 25789 | 53235313857c41f2a5b8cb9bd842d9c6f0d18bec7440962cb01c15a2363e2d57 |
| screenshot-stats.json | 1686 | 1e27ef80d1caa893f265e5481976ef9de7c85325811c34398a8054ec6432eb10 |
| pixel-diff.json | 2142 | 36c1b258a4e835d66558878954494cefb4321064a00ca0b00b00d3ea9a5876a2 |
| world-manifest.json | 5065 | 749c80582fb61ae352894bdab1b4aa5454c995cf3fcae98063a0ce8c1f75d110 |
| vtc1-ref-manifest.json | 4630 | 63c01659ca1aa7a20844d872ee814b3a3ac1e086abf07ee76888f34fc9aa0faf |
| avif-world-stats.json | 2035 | 1cb9ba61235ea946e3a5a23803ec6752987208cbff752f9621d88f714f31b5b4 |
| vtc1-ref-world-stats.json | 2844 | 6c5e33d280380e887dc2e5e4fe5c33a1044eb1ddabd044eaff47db020f2bff53 |
| browser-report-avif.json | 6955 | 95c19fa49d236afa501c8e4a72fe9a328e9cfb3bef1e29daeac114bc56e53f7a |
| browser-report-vtc1-ref.json | 9463 | 75e7979e917cc4b04a56b6ec0069f0268a57ec4372438d6ae42da08489fc5feb |
| vtc1-ref-conversion-report.json | 4570 | 8057882924247abcda1895a1e9fc683fa603ade6a45ab1e919bb60e1ec85fef5 |
| browser-avif-world-vtcm-pregen-static.png | 452343 | 1a164bf95f9d2ddd6102ac4ba41fb1c9760a0b79c2fcbb64cd93c8a69c547a0d |
| browser-vtc1-ref-world-vtcm-pregen-static.png | 462653 | 1a07e2f7fb96d21d6af644159106023c0125abc98a45ddd4e78cfb4186a4dd8a |
