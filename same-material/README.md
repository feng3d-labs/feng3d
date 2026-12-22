# 同场景同材质同颜色对比证据（basalt_citadel，item210 / PR #1117）

- 日期：2026-12-22（Asia/Shanghai）
- 证据绑定源码 head：**`88e8e7bb22020e2f9b4c88b569d1a9d5d8d62a04`**（PR #1117 final head；干净树 `git status --porcelain` 为空，`workingTreeDirty=false`）
- 采集生成时间：`2026-12-22T10:40:17.718Z`；指标生成时间：`2026-12-22T10:40:22.559Z`；live 指纹抓取：`2026-12-22T10:34:32.273Z`
- 环境：Windows · Node v20.19.0 · Playwright 1.62.0 · headless Chrome **159.0.8154.60** · 视口 **1440×840 DPR=1** · 同机同浏览器顺序采集 · NVIDIA Ampere（`nvidia/ampere`）
- 资产：`basalt_citadel` 同一几何页数据（2,962/2,962 非根页 CRC32 与字节数一致；3,145,728 源三角 / 56,592 簇 / 2,963 页）；feng3d 侧同源 VGC1 17,138,605 B sha256 `22e0f1bb33012b80ca83f890ea08b73eff9e859370da42343cb150bc6a2df1e6`（不入库，已 `.gitignore`），VM 侧线上 `static-assets/vgs/basalt_citadel.vgs` 16,299,265 B sha256 `375306a9…` + `meta/basalt_citadel.vmt3.gz` 633,300 B sha256 `16599399…`
- 目标线上指纹（2026-12-22）：`index.html` 18,947 B sha256 `51a47d7e…`；`assets/index-BmSHYBL8.js` 527,775 B sha256 `bef76f54…`（bundle checks 全部 true：`shadeStudioPbr`=true、`fn vs_sky`=true、`0.74342767`=true、`0.085, 0.058, 0.042`=true、`smoothstep(0.04, 0.88, d)`=true、`smoothstep(0.15, 0.95, d)`=true、`pow(mapped, vec3<f32>(1.0 / 2.2))`=true）；`catalog.json` 6,521 B sha256 `398ba8a4…`；VM 参考源码 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`
- 相机/投影：4 个官方 Studio 视角，两侧实测 eye 偏差 0（≤8.9e-16）；FOV 50°；near/far 0.05/160；背景 = VM `fs_sky` 全屏渐变天空；曝光/编码 = ACES×1.15 + γ2.2 直写非 sRGB 画布（无后处理）
- 前景掩膜：与目标 `fs_sky` 期望天空色任一通道差 >1（允许 GPU float→unorm 的 1 LSB 舍入）；overview/spire 前景像素数与 feng3d GPU `coveredPixels` 精确一致（240,597 / 759,280）。IoU 严格阈值 **≥0.99994**（不四舍五入；check 用原始比值判断）

## 量化结果（逐像素，全帧 1440×840 = 1,209,600 px；与 metrics.json / verify-report.json / docs/benchmarks/210 JSON 完全同值）

| 视角 | Before vs 目标 mean/p95 · SSIM · ΔE76 | After vs 目标 mean/p95 · SSIM · ΔE76 | After 前景 SSIM / 直方图交集 | After 轮廓 IoU（8 位） | 前景像素 After/Target | 前景占比 After=Target |
|---|---|---|---|---|---|---|
| Hero Overview（全貌） | 14.70 / 57.67 / 0.7500 / 9.57 | **0.0106 / 0.00 / 0.99977 / 0.0056** | 0.99884 / ≥0.9999 | **1.00000000** | 240597 / 240597 | 19.89% |
| Spire Close-Up（塔尖近景） | 30.55 / 80.33 / 0.5330 / 21.85 | **0.0008 / 0.00 / 0.99999 / 0.0013** | 0.99999 / ≥0.9999 | **1.00000000** | 759280 / 759280 | 62.77% |
| Terrace Grazing（阶梯掠射） | 44.19 / 90.33 / 0.3330 / 34.91 | **0.0016 / 0.00 / 0.99998 / 0.0018** | 0.99998 / ≥0.9999 | **1.00000000** | 1101065 / 1101065 | 91.03% |
| Micro-Relief（微距浮雕） | 39.55 / 76.33 / 0.4054 / 36.16 | **0.0052 / 0.00 / 0.99989 / 0.0038** | 0.99987 / ≥0.9999 | **0.99999706** | 1018996 / 1018997 | 84.24% |

- 指标口径：mean/p95 为逐像素 RGB 三通道平均绝对差（0–255）；p95=0 表示 ≥95% 像素完全一致；ΔE76 为 CIELAB D65；SSIM 为 8×8 亮度块均值；直方图为 32-bin 归一化交集；区域采样为前景 bbox 3×3 网格（见 `metrics.json`）。
- 剩余差异：After 仅 0.157%–0.305% 像素有任何差异；>4/255 的像素 2–899 px；>32/255 仅 1–41 px（最大单像素差位于轮廓/LOD 三角形边缘与高光屏幕导数处，如 overview x=783,y=631）。原因=feng3d 与 VM 的 LOD/Hi-Z 遮挡剔除实现差异导致的极少数轮廓像素覆盖差 + 浮点/导数 1 ULP 量化；不是材质/光照/tonemap 参数差异。Before 背景与目标不同（#080a0d 纯色），其差异来自贴图 PBR+阴影+GTAO+IBL+ACES 管线，不作为公平对比口径。
- 校验：`verify-report.json` **PASS (66/66)**；包含 `meta.gitHead`、`meta.workingTreeClean`（`workingTreeDirty=false`）、`rawPngs.count`（12/12 + bytes/sha256）、相机 eye/FOV/near-far、studio 强制关闭高级特性、After 阈值（含 IoU 严格 ≥0.99994）、Before 确实有差异、0 console/page error。

## pinned 文件（全部在本目录；无本机绝对路径/密钥）

- `raw/studio|advanced|vm-<pose>-clean.png`：**12 张原始无损 1440×840 PNG**（与验证输出逐字节一致；verify 与 metrics 均记录 SHA256）。
- `verify-report.json`：独立验收 report（53/53 checks + gitHead/workingTreeDirty/generatedAt/rawPngs）。
- `metrics.json`、`capture-results.json`、`live-fingerprints.json`、`manifest.json`：均绑定 gitHead `88e8e7bb22020e2f9b4c88b569d1a9d5d8d62a04`、`workingTreeDirty=false`、生成时间与逐文件 bytes/SHA256。
- `contact-sheet.jpg`（1600×1165）、`compare-{overview,spire_closeup,terrace_grazing,micro_relief}.jpg`（1600×900）、`basalt_citadel-<pose>-{before,after,target}.jpg`（12 张 1440×840，JPEG q88 由无损 PNG 转码）。

| 文件 | 字节 | SHA256 |
|---|---:|---|
| `basalt_citadel-micro_relief-after.jpg` | 313653 | `28b2a4333fad04b268259d3484b59607719d2fe08f22729a2286064e3f29c105` |
| `basalt_citadel-micro_relief-before.jpg` | 272921 | `a70c3e2d07e419439718bd5f2528618b63f62ec56063ec141d3217ebbd2ebec2` |
| `basalt_citadel-micro_relief-target.jpg` | 313667 | `7d13f2af876e1a3dbd5bcf5d9065f5279f0bf8b234dd0e0f19f08499baef4a00` |
| `basalt_citadel-overview-after.jpg` | 129471 | `5f9540c29acb374c584f52fc460719a2c548bb84715429a593e97cc58e034a28` |
| `basalt_citadel-overview-before.jpg` | 118729 | `36417ba3efce34202e1928590618bea4877fd8a9d4ec53e7d1cd8cd411e63bd2` |
| `basalt_citadel-overview-target.jpg` | 129523 | `b19ecbf68f5ed47e21761223f1493b4f2a93072012e18c6293d7444188ba7858` |
| `basalt_citadel-spire_closeup-after.jpg` | 210387 | `9fd71deeae93a214a8d5f2eef253367a3bfecd2f746f3b7e797dccae509fe05a` |
| `basalt_citadel-spire_closeup-before.jpg` | 218815 | `e35659baabb5f73b19950a3de3006c8d0cb50eb51461ff371dddce812fba13ed` |
| `basalt_citadel-spire_closeup-target.jpg` | 210358 | `6ca83fc4ebe4f05c432f38f4096b3b13564f0a5edc3ded0b7d679f6dbdc68fbb` |
| `basalt_citadel-terrace_grazing-after.jpg` | 304964 | `5b18b0b6273ca178bf9849c65af90a96643b9fec7f116538f2113eefac06597b` |
| `basalt_citadel-terrace_grazing-before.jpg` | 271526 | `3cbc93b2f6e0827c984784a9fc26900e1f6d31f83e77de15318afbefa3044e7c` |
| `basalt_citadel-terrace_grazing-target.jpg` | 304971 | `7093b69d38ff14a4fdfdc9fddffc6fefaa59e8612b3d89c63563c4edee22d0d9` |
| `capture-results.json` | 45348 | `659158264840adf6bf433bed1f3494856bd1477c614b39d1b6df549a7213f967` |
| `compare-micro_relief.jpg` | 345763 | `00d7dbed119e7d18497cfae4a09eb69beb6614c2a94791f661f72f9a01544700` |
| `compare-overview.jpg` | 241414 | `2574c24f4fcdc60830fc5483a9ceac11b244e136786ca75a824a3b4099fc44c5` |
| `compare-spire_closeup.jpg` | 309134 | `bb22b7748053b6816500310650c83618c194415200e53d6a9c8fd416f7010be6` |
| `compare-terrace_grazing.jpg` | 357225 | `c0c947f68e6d85921a7f89682fd7289dc5f65fdee10689acb27380f3eebb3506` |
| `contact-sheet.jpg` | 396205 | `69b1f717b570ecbdafcdd3b393d1601107b1d0409d8a1b24a428dda72e2dbf08` |
| `live-fingerprints.json` | 2050 | `b7ca246110877c71bb7d1994c901618f33ffed1b5945728fceaef0acdabd6a19` |
| `metrics.json` | 68664 | `a58b56793336752c8ed2a354715a350e58b293ff8d9372ac57bfc971fcea4575` |
| `raw/advanced-micro_relief-clean.png` | 1629211 | `640e22db858382c252a2f7995fd25451286f62dea56b327250e23801dbce5921` |
| `raw/advanced-overview-clean.png` | 546228 | `1a84f114b4ee750733a355419fb9a00452e8fc9ff5fa69d2608b864d329d8b5e` |
| `raw/advanced-spire_closeup-clean.png` | 1229817 | `a0ac0cd3203c1cc5a5c3a81bcf3f2fa04260cb0cbfa617dd07d1b679668cdbde` |
| `raw/advanced-terrace_grazing-clean.png` | 1653512 | `4b46d51e2efce7fee8e360c292f40dc1c68a78c42e316fd29515f0a2086740a8` |
| `raw/studio-micro_relief-clean.png` | 1702389 | `76d85a8b621b1789f96018aa69329aba450704ce0d59201fe37fd51115a1818b` |
| `raw/studio-overview-clean.png` | 644030 | `8e535176a5ddcaca220f4aa705564f377ba763ad2a06fc43d42c5fdaf7a4b71c` |
| `raw/studio-spire_closeup-clean.png` | 1162701 | `8b97b5c9c18226e7443c1edb728411e167255c9e0e13b9feb98d6c3e8d06f08e` |
| `raw/studio-terrace_grazing-clean.png` | 1675964 | `4c8d913376dd8d96e24bb0768824267114c993d7cf0b82c358f8456f5443feb9` |
| `raw/vm-micro_relief-clean.png` | 1702354 | `9e2a581ba94df1d226bcb026aa2a5a8497aa8b27f88c88c2c42216efc49dd9cc` |
| `raw/vm-overview-clean.png` | 644074 | `4732ef2204cec63d1fc5f0b13de0516c92aea2bb849b90b0d124c73a365526aa` |
| `raw/vm-spire_closeup-clean.png` | 1162649 | `0bbe7306626eaf5f27efccf793f0a65a4fa6de1e4a2dc81d7c916a07b007c969` |
| `raw/vm-terrace_grazing-clean.png` | 1676053 | `0c92427dfd8903e3ce51765ae330306befa6909c91b1da3c181df4e50151601c` |
| `verify-report.json` | 90494 | `636c33f503507239a6042f9b2db07d652921107a1a83dd09e5640a53d06abc73` |

## 复跑（干净 clone / 本地 dev server；需按 docs 放置 basalt_citadel.vgc，不入库）

```sh
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3517
node packages/feng3d/examples/src/renderer/virtualMeshStudioPbrVerify.mjs \
  --fg-url http://127.0.0.1:3517/src/renderer/VirtualMeshDemo.html \
  --out ./tmp/vm-studio-pbr-evidence
# 期望 RESULT: PASS (66/66 checks，live VM 线上；--vm-images 53/53)；report.json 写 gitHead/workingTreeDirty/generatedAt + rawPngs SHA256
```

详细说明/限制见主仓 `docs/virtual-mesh-same-asset.md` §6.3 与 `docs/benchmarks/210-same-material-metrics.json`。
