# 同场景同材质同颜色对比证据（basalt_citadel，item210）

- 日期：2026-12-22（Asia/Shanghai）
- 源码提交（功能）：`3c38948cb3be3426243c795c8440bc9d8ff756a1`（分支 `feat/virtual-mesh-same-material-compare`，基于 master `de629ec9`）
- 环境：Windows · Node v20.19.0 · Playwright 1.62.0 · headless Chrome **159.0.8154.60** · 视口 **1440×840 DPR=1** · 同机同浏览器顺序采集（先 feng3d 后 VM 线上）· NVIDIA Ampere（`nvidia/ampere`）
- 资产：`basalt_citadel` 同一几何页数据（2,962/2,962 非根页 CRC32 与字节数一致；3,145,728 源三角形 / 56,592 簇 / 2,963 页）；feng3d 侧为同源重建的 VGC1（17,138,605 B，sha256 `22e0f1bb33012b80ca83f890ea08b73eff9e859370da42343cb150bc6a2df1e6`，不入库），VM 侧为线上 `static-assets/vgs/basalt_citadel.vgs`（16,299,265 B，sha256 `375306a9…`）+ `meta/basalt_citadel.vmt3.gz`（633,300 B，sha256 `16599399…`）
- 目标线上指纹（2026-12-22 抓取，与 2026-12-18 一致）：`index.html` 18,947 B sha256 `51a47d7e7b6ccd0946a1fc43aea5f47e1fbe1e999ba83902e67ae5e2635b762c`；`assets/index-BmSHYBL8.js` 527,775 B sha256 `bef76f54367a91fbf141ea28c354dd670baf6c609a36739c802c0c5bbbbfd3c6`；`catalog.json` 6,521 B sha256 `398ba8a4d4cd54d196f43b9d8d6f1877abe1ea3fdedd99ca7fdfdf8e6b27536c`；VM 参考源码 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（`src/engine/shaders/render_mesh.wgsl`、`src/engine/renderer.ts`、`src/engine/math.ts`）
- 相机/投影：4 个官方 Studio 视角，两侧 `eye` 偏差 0（≤1e-15）；FOV 50°；near/far 0.05/160；背景 = VM `fs_sky` 全屏渐变天空；曝光/编码 = ACES×1.15 + γ2.2 直写非 sRGB 画布（无后处理）

## 同材质/同颜色量化（逐像素，全帧 1440×840 = 1,209,600 px）

| 视角 | Before（feng3d 高级 PBR+GTAO+阴影+IBL+ACES）vs 目标 | After（feng3d Studio PBR 对齐）vs 目标 | After ΔE76 | After 差异像素占比 | 前景轮廓 IoU |
|---|---|---|---|---|---|
| overview | mean 14.70 / p95 57.67 / SSIM 0.7500 / ΔE 9.57 | **mean 0.0106 / p95 0 / SSIM 0.99977 / 直方图 ≥0.9999** | 0.0056 | 0.157% | 0.999938 |
| spire_closeup | mean 30.55 / p95 80.33 / SSIM 0.5330 / ΔE 21.85 | **mean 0.0008 / p95 0 / SSIM 0.99999 / 直方图 ≥0.99997** | 0.0013 | 0.208% | 1.000000 |
| terrace_grazing | mean 44.19 / p95 90.33 / SSIM 0.3330 / ΔE 34.91 | **mean 0.0016 / p95 0 / SSIM 0.99998 / 直方图 ≥0.99997** | 0.0018 | 0.239% | 0.999999 |
| micro_relief | mean 39.55 / p95 76.33 / SSIM 0.4054 / ΔE 36.16 | **mean 0.0052 / p95 0 / SSIM 0.99989 / 直方图 ≥0.9999** | 0.0038 | 0.305% | 0.999983 |

- 指标口径：mean/p95 为逐像素 RGB 三通道平均绝对差（0–255）；p95=0 表示 ≥95% 像素完全一致；ΔE76 为 CIELAB D65；SSIM 为 8×8 亮度块均值；直方图为 32 bin 归一化交集；前景掩膜 = 与 `fs_sky` 期望天空色任一通道差 >8；区域采样为前景 bbox 3×3 网格（见 `metrics.json`）。
- 剩余差异：After 仅 0.16%–0.30% 像素有任何差异；>4/255 的像素 2–899 px；>32/255 仅 1–41 px（最大单像素差位于轮廓/LOD 三角形边缘与高光屏幕导数处，例如 overview x=783,y=631）。来源为 feng3d 与 VM 的 LOD/遮挡剔除实现差异导致的极少数轮廓像素、以及浮点求值顺序/导数在边缘像素上的 1 ULP 量化差；不是材质/光照参数差异。Before 的差异来自贴图 PBR + 阴影 + GTAO + IBL + ACES 管线与目标程序化 Studio PBR 不同，不作为公平对比口径。
- 校验：`virtualMeshStudioPbrVerify.mjs` 50/50 checks PASS（含两侧 0 console/page error、相机对齐、Studio 模式强制关闭高级特性、量化阈值）。

## 文件

- `contact-sheet.jpg`：总览（4 视角 × Before/After/Target + 指标）。
- `compare-{overview,spire_closeup,terrace_grazing,micro_relief}.jpg`：逐视角并排图（1600×900，含指标表）。
- `basalt_citadel-<pose>-{before,after,target}.jpg`：单侧干净截图（1440×840，JPEG q88，由无损 PNG 转码；无损 PNG 与指标在 `reports/feng3d-vm-same-material/raw/` 本地）。
- `metrics.json`：逐像素/区域/相机/溯源完整指标。
- `live-fingerprints.json`：目标线上页面/bundle/catalog 哈希与 basalt 资产探测。
- `capture-results.json`：三次采集的页面状态/相机/HUD/错误日志摘要。

复跑（需本地 dev server + 按 docs 放置 `basalt_citadel.vgc`，不入库）：

```sh
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3517
node packages/feng3d/examples/src/renderer/virtualMeshStudioPbrVerify.mjs \
  --fg-url http://127.0.0.1:3517/src/renderer/VirtualMeshDemo.html \
  --out ./tmp/vm-studio-pbr-evidence
# 期望 RESULT: PASS (50/50 checks)
```

详细说明与限制见主仓 `docs/virtual-mesh-same-asset.md`「同材质同颜色对比（Studio PBR 公平对比模式）」节与 `docs/benchmarks/210-same-material-metrics.json`。
