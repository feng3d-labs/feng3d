# 虚拟几何（`@feng3d/virtual-mesh`）变更记录

> 状态：**现行**（2026-12-22）。记录 M1 原型与 M2 Phase A / Phase B / Phase C / Phase D / Phase E / Phase E2 / Phase F 的版本/变更：特性、关键 PR/commit、已知限制与剩余项。发布前检查与发布步骤见 [virtual-mesh-release.md](../virtual-mesh-release.md) §4；用户入口见 [virtual-mesh-user-guide.md](../virtual-mesh-user-guide.md)。

## [Unreleased] M2 #1059 Phase F-B Phase 2（GPU 虚拟地址 / 多级页表 GPU 集成，opt-in；默认路径不替换）— 2026-12-22（base `b7c88fda`；Refs #1059，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：Phase 2a GPU 页表 storage buffer/TSL 查表 + Phase 2b 共享 GPU 4 KB 页池桥接已实现（分支 `feat/virtual-mesh-1059-virtual-memory-phase2`，独立 worktree/base master `b7c88fda`）；**显式 opt-in（`WorldDemo ?vm=1`），默认关闭，现有共享页池默认流式渲染路径不变**；#1059 保持 OPEN（剩余 `compact()`/显存回收查询/真实页表驱动间接寻址/跨机与移动端矩阵等）。

- **Phase 2a（GPU 页表缓冲/上传/TSL 查表）**：新增 `packages/virtual-mesh/src/GPU/virtual-page-table.ts`（`createGpuPageTable`/`decodeGpuPageTableLookup`：复用 Phase 1 8 B PTE/4 KB 页表页布局映射为 `array<u32>` storage buffer——2 词/PTE、1024 词/页、256 B 对齐、根表索引 0 偏移 0、容量 `maxTables×4096` 默认 64 表=256 KiB；`sync()` 逐页表页 diff 增量 `queue.writeBuffer`；无 device CPU 镜像回退；`lookup()`/`decodeGpuPageTableLookup` 与 shader 同语义 status 0/1/2、越界保护；真实 GPUBuffer 经 `Buffer`/`WGPUBuffer` 计入设备统计、`dispose()` 释放）、`shaders/tsl/virtualMemory.ts`（`buildVmPageTableLookupShader`：TSL 单源 4 级展开查表 compute，3 storage+1 uniform、uniform `params=(queryCount,maxTables,0,0)`、输出 `[physicalPage,meta,status,leafTableIndex]`）、`GPU/virtual-page-table-lookup.ts`（`runGpuPageTableLookup`/`packGpuLookupRequests`/`decodeGpuLookupResultAt`：真实 compute 预热/repeats/回读/计时/编译信息）。
- **Phase 2b（共享 GPU 页池桥接，opt-in）**：新增 `packages/virtual-mesh/src/GPU/virtual-memory-pool.ts`（`createVirtualMemoryPoolBridge`：驻留逻辑页 `ownerId#pageId`→稳定 48-bit VA + 4 KB 逻辑物理页槽→共享页池 `SharedGpuPageLayout` 四流块偏移（不复制页池显存）；`onPageInstalled/onPageEvicted/remapPage` 驱动 `mapPage/unmapPage/remapPage` + PTE 增量同步；`reconcile()` 以共享页池 resident 集合为权威修复漂移；`onFeedback`/`onGhostBypass` 接入控制器新增可选回调 `onFeedbackApplied/onGhostBypass`（默认不调用、不改变既有行为）；`isStale` 按物理页槽/mappingEpoch/PTE generation 判过期；页表上限/物理页槽上限/VA 耗尽/无设备优雅降级并记录 `fallbackActive/fallbackReason/errors`，不抛错打断默认渲染路径）；`VirtualMeshStreamingOptions.virtualMemory` 显式传入才启用；`VirtualMeshStreamingSetup`/`VirtualMeshStreamingStats`/`VirtualMeshStreamingMemoryBreakdown` 暴露统计；`VirtualMeshWorldDemo ?vm=1`（`maxTables=64`/`maxPhysicalPages=4096`）与 `window.__vmWorld` 验收入口（`getVirtualMemoryStats/verifyVirtualMemoryCpu/verifyVirtualMemoryLookup/reconcileVirtualMemory/...`）；**未修改 Phase 1 `streaming/virtual-memory.ts` 及其既有测试、未改 ORM/AVIF/VWP1/PR #1120 TSL 文件**；未 npm publish/未推 tag/未改许可。
- **单测/回归**：新增 `test/virtualMemoryGpuPhaseF.spec.ts` **10 条** + `test/virtualMemoryPoolPhaseF.spec.ts` **9 条**（含 fake GPUDevice/fake compute 驱动真实宿主链路、PTE 布局/增量上传/查表/越界/回退、共享页池 LRU 压力淘汰映射对账、reconcile 漂移、feedback/ghost 控制器钩子接线、generation/stale/remap、页表/物理页/VA 上限降级、fake GPUDevice 页表缓冲生命周期与篡改检测）；`packages/virtual-mesh` **60 文件（56 passed + 4 skipped 基准）/ 439 passed + 4 skipped（443）**（+2 文件/+19 条）；另有验收脚本回归 `scripts/test/virtualMemoryPhase2Verify.spec.ts` **3 条**（无错误通过、`requestFailed` 非空必须使 `zeroErrors`/`zeroRequestFailures` 失败）；全仓排除无关 `gateExitCodesRoster.spec.ts` **502 文件（498 passed + 4 skipped）/ 5,306 passed + 5 skipped（5,311）**（含该 spec 503 文件/5,331+5）；`virtual-mesh` 覆盖率 行 85.3/语句 83.6/分支 76.5/函数 89.1（文件 83/88），地板/一致性通过（CI exact-head 为准；本地 `check-coverage-inflation` 出现既有 `packages/ui/src/text/TextMetrics.ts` 受 worker 分布的偶发候选，与本次改动无关）。
- **浏览器证据/量化（headless Chrome 真实 WebGPU，1440×840，干净 head）**：`scripts/verify-virtual-mesh-virtual-memory-phase2.mjs` 同世界包 `world_demo.vwp1` A/B（`?streaming=1&bc=1` vs `?streaming=1&bc=1&vm=1`）**43/43 PASS**：两用例 0 console/page/validation/requestFailed error；`#webgpu` 截图 297,471 B/sha256 `c357f8a9…`（非背景 14.6%）完全一致、逐像素差异 0/1,209,600；设备 `bufferMemory` 差值 262,144 B=页表缓冲容量（64×4096），共享页池 `gpuBufferBytes` 两用例均 8,383,488 B；页表实际 4 表=16,384 B、同步 5 次/写 8 页表页/32,768 B、映射页 5=驻留页 5（3 owners）、reconcile 漂移 0、`errors=0`；CPU 镜像 11 检查 0 mismatch、真实 GPU 查表回读 262,144 B 0 mismatch、8 查询（6 valid/2 unmapped）0 mismatch、generation 5 页 0 mismatch、编译 0 error/0 warning；查表耗时 16,384×4（多次采集范围）：GPU 2.5–4.5 ms（≈35–75 ns/query）+回读 1.5–5.0 ms vs CPU translate 5.0–11.0 ms（≈90–170 ns/query，GPU 约 1.2–4.0×）；稳态帧 off/on p50 16.4–17.0/p95 16.5–20.0 ms（阈值 on p95 ≤ off p95×1.5+4）；世界 `workerJobs=4`/共享解码池 4/贴图 mip `workerJobs=4`、`mainThreadBlockMs` 全 0；dispose 后页表/页池自有资源释放且无新 error；证据 pinned `pr-screenshots@1af4543/1059h/`（report.json/vm-off.png/vm-on.png/README.md/manifest.json）。
- **收益结论/限制/回滚**：opt-in，不替换默认流式渲染路径（原共享页池直接块偏移无查表成本；Phase 2 额外 256 KiB 元数据与页表写入未带来稳态帧时间收益；WebGPU 无硬件 VA/物理绑定未解除；GPU 查表 microbench 约 1.2–4.0× CPU（单机多次采集范围，非端到端渲染提速））；`compact()` 空页表回收/显存回收查询未做（未改 Phase 1 语义；GPU sync 已预留页表收缩写 0 路径）、页表容量/物理页槽为固定护栏、渲染 fetch 未改页表间接寻址、实时世界仅 5 驻留页/0 淘汰（淘汰/重装/remap generation 由单测覆盖）；回滚：不传 `virtualMemory`/不加 `?vm=1` 即走默认路径，或移除本批新增文件与可选接线；详见 [virtual-mesh-virtual-memory.md](../virtual-mesh-virtual-memory.md) §3–§7、[virtual-mesh-streaming.md](../virtual-mesh-streaming.md) §9.8、[virtual-mesh-tests.md](../virtual-mesh-tests.md) §22。

## [Unreleased] M2 #1060 Phase F-B（VWP1 AVIF 直存实现，显式 opt-in；默认仍 VTC1+VTCM）— 2026-12-22（base `eece23ea3`；Refs #1060，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：VWP1 AVIF 直存按已合并设计（PR #1113 / merge d6ac9edd）实现；默认仍保留 VTC1 + 内嵌离线 VTCM；AVIF 直存为显式 opt-in（spec `format:'avif'`/--avif-direct）；#1060 保持 OPEN（合并/剩余真实 2K 素材与后续优化）。

- **格式/工具**：VWP1 TextureTable 布局不变（68 B + id），新增 `encoding=4 = AVIF`（原始 AVIF blob）；含 AVIF 时 Header major.minor=1.1（纯 VTC1 世界仍 1.0/旧字节不变）；manifest `textures[i].avif` 摘要必填（offset/length/width/height/crc32/sha256/semantic/colorSpace + 可选 hasAlpha/av1Profile），二进制为权威、摘要不一致/缺摘要/非 AVIF 带摘要/minor 不一致拒绝；AVIF 与 `mipCache`（VTCM）互斥；新增 `tools/vgm-offline/avif-vwp1-meta.mjs`（ftyp/ispe/av1C 解析）、`pack-vwp1` `format:'avif'`/`avif`/`--avif-direct`、`vwp1-codec.mjs` build/verify 与 `vwp1-format.ts` 解析/稀疏前缀校验。
- **运行时**：`format/avif-direct.ts` `decodeAvifTexture`（缺省复用既有 `createImageBitmap` + Canvas2D → RGBA8；Node/宿主可注入 `decodeAvif`；尺寸校验；失败 1×1 品红占位）；`virtual-world-loader.ts` 静态路径与 `world-streaming.ts` Range 路径 AVIF 分支（统计 `textureAvifDirectCount/Requests/Bytes/DecodeMs/Failures`、失败占位不抛错、rangePlan 含 AVIF 条目；`textureDecodeSource='main'`，AVIF 解码耗时同时计入 `textureAvifDirectDecodeMs` 与 `textureMainThreadDecodeMs`；`mainThreadBlockMs=0` 仅 VTC1 mip Worker 指标、不代表 AVIF 解码零耗时）；合成 `Vtc1DecodedTexture`（RAW_RGBA8）经 `decodedTextures` 回退复用 RGBA8 上传（`source=decoded`）；`VirtualMeshWorldDemo` 透传统计；不伪装内嵌 VTCM（pregen 0 命中）。
- **量化（1K 入库 AVIF 集 335,284 B，本机/浏览器最终干净 head）**：AVIF 直存世界 VWP1 **365,936 B**（2 资产 + 4×1K AVIF）；VTC1+VTCM 参考贴图 4,893,864 B（VTC1 3,670,272 + VTCM 1,223,592）；GPU 显存 RGBA8 完整 mip 约 **22,369,616 B** vs BC 直传 **4,893,448 B**（约 **4.57×**，直存主要代价）；浏览器 3 用例（静态/流式/auto）`allZeroErrors=true`、0 error、pregen 0 命中符合预期、流式按 Range 取回 AVIF（4 请求）；同相机 VTC1+VTCM 参考 A/B：参考截图 462,653 B sha256 `1a07e2f7…`（非背景 17.63%）vs AVIF 截图 452,343 B sha256 `1a164bf9…`（非背景 17.62%），逐像素 RGB 最大通道差 mean 2.0049、p95 4、max 162、PSNR 30.088 dB、>32/255 1.168%（阈值 mean≤4/p95≤8/PSNR≥28 dB/>32≤2%，偏差来自浏览器 AVIF 解码 RGBA8 vs 离线 BC 有损重编码与 VTCM mip，非几何/相机/材质/光照差异）；`gpuDirectChannels/gpuBytes` 仅统计压缩直传（AVIF RGBA8 路径为 0/不计入，后续扩展口径）；证据 pinned pr-screenshots（截图/非背景/亮度/哈希与报告）。
- **限制/未做（如实）**：运行时当前用 `createImageBitmap`（未用 ImageDecoder，后续可优化）；AVIF 解码为 RGBA8 上传导致显存 4.57×；`avif-set-to-vtc1 --copy-avif-to-world-spec` 未新增（可后续）；#212 ORM Cb-null 固定金属度已由 PR #1116 合并入 master（opt-in，默认仍 RGB ORM，本 PR 不修改 ORM 默认）；未 npm publish/未推 tag/不改许可/不碰 Pi/手机 P40/系统。
- **测试**：新增 `packages/virtual-mesh/test/worldAvifDirectPhaseF.spec.ts` **8 条**（含 C-4 统计与 C-5 manifest avif 摘要篡改/minor 与 AVIF 条目不一致负向拒绝）；合并 master #1116/#1117/#1119 后本机 `virtual-mesh` **58 文件（54 passed + 4 skipped）/ 420 passed + 4 skipped（424）**，全仓 **501 文件（497 passed + 4 skipped）/ 5,312 passed + 5 skipped（5,317）**（exact-head CI 复核）。

## [Unreleased] 同场景同材质同颜色对比（VM Studio PBR 公平对比模式，PR #1117）— 2026-12-22（base `1feb729`；`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：负责人反馈旧对比图「自研程序化 PBR+GTAO 2-Mip+2048² 阴影+cubemap IBL+ACES」与目标 webgpu-virtual-mesh 单资产默认 Studio PBR 的材质/颜色不一致；本批新增与目标同着色/同光照/同天空/同 tonemap/同输出编码的公平对比模式，原高级模式保留为可选 before 对照；旧「只比较几何/不比较颜色」口径已作废（几何专项保留为附加证据）。

- **目标管线查明（可复现）**：VM 线上单资产默认 `shadeStudioPbr`/`fs_sky`（`vm-ref@563e2b04` `src/engine/shaders/render_mesh.wgsl` + 线上 bundle `/assets/index-BmSHYBL8.js` 527,775 B sha256 `bef76f54…`；`index.html` sha256 `51a47d7e…`；`catalog.json` sha256 `398ba8a4…`）：程序化 Studio PBR（AABB 高度分层 + cavity 调色/粗糙度/金属度 + 屏幕导数方差 + 3 点预归一化棚拍光 GGX/Smith-Schlick/Schlick + 半球环境光 + cavity 边缘光）→ ACES×1.15 → `pow(γ2.2)` 直写非 sRGB 画布；全屏 `fs_sky` 渐变天空（less-equal、不写深度）；**无贴图/无阴影贴图/无 GTAO/无 IBL cubemap/无后处理/无体积光/无 MSAA-FXAA**；单资产默认相机 `fov=48°, near=0.05, far=160`；4 个 Studio 视角共用同一材质（无视角/地形分支）。
- **feng3d 对齐实现**：新增 `packages/virtual-mesh/src/shaders/tsl/studio.ts`（TSL 单源生成 WGSL；`buildVmStudioShaders()`/`buildVmStudioSkyShaders()` 与目标逐值常量/公式一致，无贴图/阴影/环境绑定）；`VirtualMeshScene.studioPbr`（默认 false，开启后运行期优先于贴图 PBR/阴影/GTAO/IBL/后处理/AA/逐三角形剔除）；`VmRenderUniforms` 增 `aabbMin`/`aabbExtent`（保留 #1059 `instanceTransform`，176 B）；`VirtualMeshDemo?studio=1` 公平对比模式与 `__vm.setStudioPbr()/setFov()/setCameraClip()`、HUD 状态；高级模式 `?pbr=1&shadows=1&ssao=1&ibl=1&assetmat=procedural` 保留可选；`readGpuStats().material.pbr`、间接分发显存分项、阴影 uniform/sharedShadow 标记在 Studio 模式统一按 `pbrActiveNow`/关闭处理；新增 `test/studioPbr.spec.ts` 6 条（含顶点复用 PBR 簇路径与 uniform 字段顺序/绑定集成断言）+ `shaders.spec.ts` 反射计数；`virtual-mesh` 合并最新 master（含 #1116 ORM 8 条与后续 #1119 补 generation/导出 2 条）后 57 文件（53 passed + 4 skipped）/ 412 passed + 4 skipped（416）；全量 CI 500 文件（496 passed + 4 skipped）/ 5304 passed + 5 skipped（5309）。
- **证据/量化（2026-12-22，Windows / Chrome 159.0.8154.60 headless / 1440×840 DPR=1 / 同机顺序采集；最终 head 干净树 `git status --porcelain` 为空）**：同资产 `basalt_citadel`（2,962/2,962 页 CRC 一致）、4 官方视角、同相机（两侧 eye 偏差 0）、FOV 50°、near/far 0.05/160、同背景/曝光；前景掩膜 = 与目标 `fs_sky` 期望天空色任一通道差 >1（1 LSB 舍入容差）；**After（Studio PBR）vs VM 线上**：mean |ΔRGB| 0.0008–0.0106/255、p95=0、SSIM 0.99977–0.99999、ΔE76 0.0013–0.0056、32-bin 直方图交集 ≥0.9999、前景 IoU **0.999997–1.0（严格阈值 ≥0.99994，四视角 1.000000/1.000000/1.000000/0.999997）**、差异像素 0.157%–0.305%；**Before（高级模式）vs VM 线上**：mean 14.70–44.19、p95 57.67–90.33、SSIM 0.3330–0.7500、ΔE76 9.57–36.16。复跑脚本 `packages/feng3d/examples/src/renderer/virtualMeshStudioPbrVerify.mjs`：RESULT PASS **66/66（live VM 线上；--vm-images 53/53）**、0 console/page error；pinned 证据在 `pr-screenshots` 分支 `same-material/`（证据 commit/逐文件 bytes 与 SHA256/HTTP 200 清单见 PR #1117 正文；含 12 张原始无损 PNG、`verify-report.json`、`metrics.json`、`capture-results.json`、`live-fingerprints.json`，均绑定该 head `gitHead`/`workingTreeDirty=false`/`generatedAt`）；落盘 `docs/benchmarks/210-same-material-metrics.json`。
- **文档/口径/限制**：`docs/virtual-mesh-same-asset.md` 新增 §6.3（目标管线/对齐实现/复跑/指标/剩余差异原因/限制）并删除旧「只比较几何/不比较颜色」口径；`docs/benchmarks/1075-*` 与 `scripts/bench-virtual-mesh-same-asset.mjs` 旧口径改为指向 §6.3；`studio.ts` 为 VM 公开公式/常量的独立 TSL 重写（VM Apache-2.0 commit `563e2b04`），既有许可文件未改；仅覆盖单资产 `basalt_citadel`（VM 多资产 Canyon 世界路径不在本次）；不 npm publish、不推 tag；既有高级画质模式保留且不与目标做同材质宣称。

## [Unreleased] M2 #1059 Phase F-B（GPU 虚拟地址 / 多级页表 Phase 1 纯逻辑）— 2026-12-22（base `de629ec9`；Refs #1059，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：`#1059` 保持 OPEN（Phase 1 纯逻辑/接口/单测已实现；Phase 2 GPU 页表 buffer/TSL 查表/共享 4KB 页池集成与浏览器证据/量化待做）。设计见 [virtual-mesh-virtual-memory.md](../virtual-mesh-virtual-memory.md)。

- **新增模块**：`packages/virtual-mesh/src/streaming/virtual-memory.ts`（`createVirtualAddressSpace` 工厂函数；4 KB 页/48-bit VA/4 级×9-bit 页表；`mapPage/remapPage/unmapPage/translate/walk/serializeTablePages/stats/dispose`；PTE 8 B little-endian 定稿；`maxTables` 原子护栏；`rootPhysicalPage` 仅校验/记录；`remapPage` Phase 1 已提供、`compact` 留 Phase 2；无 class/模块级副作用）；`src/index.ts` 导出。
- **测试**：新增 `packages/virtual-mesh/test/virtualMemoryPhaseF.spec.ts` 12 条（选项/非法输入、映射/翻译/walk、remap/generation 与 PTE 位、稀疏高地址/unmap 不回收、跨页表边界按需分配、maxTables 原子护栏、序列化确定性/8 B 布局与未映射槽全 0、unmap 清零/重映射、rootPhysicalPage 仅记录、dispose 幂等/释放后抛错、generation 24-bit 回绕/序列化 PTE meta bit8–31 同步、src/index.ts 导出 smoke）；`virtual-mesh` 57 文件（53 passed + 4 skipped）/ 412 passed + 4 skipped（416），全仓 500 文件（496 passed + 4 skipped）/ 5,304 passed + 5 skipped（5,309）。
- **限制/剩余**：软件层（WebGPU 无硬件 VA）；Phase 2 才评估 GPU 页表 buffer/TSL 查表/页槽/代际/feedback 集成与量化，收益不足则保留可选规划层；未改 ORM 默认（Cb-null 待决策）、未改 VWP1/AVIF 文件；不 npm publish/不推 tag。

## [Unreleased] M2 #212 / #1060（ORM Cb-null 固定金属度，opt-in）— 2026-12-22（base `eece23ea3`；Refs #212/#1060，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：负责人 #212 决策「固定金属度」已实现（默认 metalness=0，每材质 scalar 覆盖，不新增独立 metalness 贴图）；**默认仍 RGB ORM（BC4x3，保留 metalness B）**，仅显式 `--orm-cb-null`/ORM BC5_RG 两通道 opt-in 启用；无逐像素 metalness 限制。`#1060` 保持 OPEN（剩余 VWP1 AVIF 直存、真实 2K 素材策略等）。

- **格式/工具**：`avif-set-to-vtc1.mjs` 新增 `--orm-cb-null` / `--metalness <0..1>`：ORM 转 VTC1 `BC5_RG` 两通道（R=AO、G=roughness，丢弃 metalness B）；spec 贴图写 `ormCbNull:true`，引用材质写 `metallicFactor`（默认 `--metalness` 0，可每材质覆盖 0..1；非法值/未匹配 ORM 明确报错；RGB 重转清除残留 `ormCbNull`）；`pack-vwp1.mjs --metalness` 仅对 ORM Cb-null/BC5_RG 缺省材质生效（RGB ORM 缺省仍 1；显式因子优先）；`vwp1-codec.mjs` 校验 ORM 语义仅支持 BC4X3_RGB/BC5_RG，按数值索引校验 manifest `ormCbNull`/材质贴图引用/metallicFactor 与二进制 MaterialTable 一致，Cb-null 缺省 0、RGB 缺省 1（旧 RGB 世界字节不变；篡改负向测试覆盖）。
- **运行时/材质**：`VirtualMeshPbrMaterial.ormFixedMetalness`；`VirtualMeshPbr`/`VirtualMeshTextureLoader`（decoded/VTC1 bytes/URL 路径）检测 `semantic=ORM + encoding=BC5_RG` 为固定金属度：`metallicFactor` 缺省 0（显式 0..1 clamp），RGB ORM 旧行为不变；`buildPbrUniformValues.params4.z` 标记；`shaders/tsl/pbr.ts` 固定分支令 `metallic=metallicFactor`，AO/roughness 仍采 BC5_RG 的 R/G，GPU 直传单张 `bc5-rg-unorm`。
- **量化（1K 样本 orm.avif 167,558 B；本机离线，@jsquash/avif@2.1.1 临时工具链）**：AVIF RGB 167,264 B vs Cb-null 118,171 B（−49,093 B / −29.35%；PSNR RGB 3ch 43.14 dB vs Cb-null R/G 2ch 40.77 dB）；VTC1 1,572,928 → 1,048,640 B（−524,288 B / −33.33%）；完整 mip GPU 字节 2,097,192 → 1,398,128 B（−699,064 B / −33.33%；1K 4 通道 BC 直传 4,893,448 → 4,194,384 B，浏览器实测一致）。2K 既有基线 RGB ORM AVIF 429,563 B 预期同向降低（仓库无 2K 源，未重编码，待复测）。
- **限制**：无逐像素 metalness（1K 样本均值 0.64、71.67% 像素 >0.1；金属/非金属混合与锈蚀细节丢失，不宣称视觉无损）；后续可升级独立 metalness 贴图；未 npm publish/未推 tag/不改许可。
- **测试**：新增 `packages/virtual-mesh/test/ormCbNullMetalness.spec.ts` 8 条（工具/spec、VTC1 BC5_RG、VWP1 打包校验、非法输入拒绝、运行时材质/GPU 字节与 params4.z、pack-vwp1 CLI `--metalness` 仅 Cb-null/RGB 默认 1、verify 篡改负向、RGB 重转残留 ormCbNull 清理）；本机 `virtual-mesh` 56 文件（52 passed + 4 skipped）/ 404 passed + 4 skipped（408），全仓 499 文件（495 passed + 4 skipped）/ 5,296 passed + 5 skipped（5,301）（此为 #1116 合并时读数；合并 #1117/#1119/#1118 后当前计数为 `virtual-mesh` 58 文件/420+4、全仓 501 文件/5,312+5（5,317），以 docs/CI.md 与 exact-head CI 为准）。

## [Unreleased] M2 #1064 Phase C（虚拟几何文档站授权并接入 Pages `/docs-site/`）— 2026-12-22（Refs #1064，`@feng3d/virtual-mesh` npm 仍 `0.1.0` 未发布）

> 状态：负责人 2026-12-22 对 #1064「发布/文档站部署」授权部署；本次**仅部署文档站**：已授权且 `pages.yml` 已接入 `/docs-site/`，**PR 仅构建校验，合并 master 后自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站、`/preview/`、`/dev/` 不替换；npm 不发布、不推 tag**（发布就绪；发布包许可/`dist` 决策未改）。#1064 保持 OPEN（AC-2 实现/本地与 PR 构建验证已达成，公开 URL 复验待合并后闭合；AC-1 待另行授权）。

- **部署接入**：`.github/workflows/pages.yml` 组装步骤新增 `node scripts/check-docs-site.mjs` 构建 + 静态校验，并复制 `tmp/docs-site-dist/` 到 `_site/docs-site/`（含 `.nojekyll`）；`pull_request.paths` 增加 `docs-site/**`、`docs/**`、`scripts/build-docs-site.mjs`、`scripts/check-docs-site.mjs`（PR 仅构建校验不部署）；`/preview/` 入口页新增「虚拟几何文档站」链接；不替换 `packages/feng3d.com` 旧站、`/preview/`、`/dev/`；**合并 master 后自动部署到 `/docs-site/`（Phase C 合并前仍 404；合并后现已上线 200（2026-12-22））**。
- **公开地址**：<https://feng3d-labs.github.io/feng3d/docs-site/>（docsify；`docs-site/` + 仓库 `docs/` 单一来源，内容同步至 Phase F 当前口径：能力/示例/边界/发布流程/计数）。
- **内容/文档同步**：`docs-site/{README.md,_coverpage.md,_sidebar.md,assets/docs-site.js}` 去掉「未对外发布」并指向 `/docs-site/` 公开地址（合并后生效）；`docs/virtual-mesh-docs-site.md` §7 更新为授权/接入状态、配置、回滚与 AC；`docs/virtual-mesh-release.md` §13、用户指南、CI §3.9 同步；本地 `check-docs-site --browser --online` 通过（静态 60→61 页/913 内部链接 0 坏链；headless 18/18 页、搜索/深色/分页、0 error；6/6 示例链接 200）+ `/docs-site/` 子路径模拟通过（43 个前缀请求、0 error）；合并后公开 URL 复验与 Range 206 记录在 PR/issue #1064。
- **回滚**：revert `pages.yml` 文档站接入块后 `/docs-site/` 返回 404，旧站与 `/preview/` 不受影响；整站可重跑上一成功 Deploy pages；详见 [virtual-mesh-docs-site.md](../virtual-mesh-docs-site.md) §7.3。
- **未做**：`npm publish`/tag/发布包许可与 `dist` 决策（待另行授权）；不改 `packages/feng3d.com` 上游快照与外部 DNS/证书/系统；无运行时/测试代码改动。

## [Unreleased] M2 #1060 Phase F-A（VWP1 内嵌离线 VTCM + AVIF→VTC1(BC) 批量链路）— 2026-12-22（base `451db4a61`；Refs #1060，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：`#1060` 保持 OPEN（剩余 VWP1 AVIF 直存、ORM Cb-null 待决策、真实 2K 素材入库/托管策略）；本批不改运行时渲染路径，仅格式可选扩展 + 离线工具 + 贴图 mip 来源接续。详见 [virtual-mesh-world.md](../virtual-mesh-world.md) §16。

- **VWP1 内嵌离线 VTCM**：`buildVwp1` 支持贴图可选 `mipCache` 字节（校验与源 VTC1 绑定）；manifest `textures[i].mipCache = { offset, length, crc32, sha256 }`（64 B 对齐 blob 区；**二进制 TextureTable 不变**、旧世界 `world_demo.vwp1` 输出逐字节不变）；`pack-vwp1.mjs --embed-mip-cache` / spec `embedMipCache` / 单贴图 `mipCache`；`parseVwp1`/`parseVwp1Prefix` 解析可选 mipCache 并新增 `getTextureMipCacheBytes`；`loadVirtualWorldAsset` 暴露 `textureMipCaches` + `stats.textureMipCacheCount/Bytes`；`openVwp1StreamingWorld` 按需 Range 取回 VTCM（同偏移共享、失败不阻断回退 Worker）并新增 `textureMipCacheCount/Requests/Bytes/Failures` 与 `textureMipCaches`；`prepareVtc1Texture`/`createPbrMaterialFromVtc1Bytes` 支持 `mipCacheBytes`（`pregen`/`auto` 命中内嵌缓存时 0 网络 sidecar、0 Worker 重编码、0 主线程阻塞，损坏自动回退）；`WorldDemo` 透传 `textureMipCaches`。
- **AVIF 贴图集 → VTC1(BC) 批量工具**：新增 `tools/vgm-offline/avif-set-to-vtc1.mjs`（语义推断 baseColor/emissive→BC1 sRGB、normal→BC5 linear、orm→BC4x3 linear；可选 `--with-mip-cache` 生成 VTCM；`--base-spec/--spec-out` 按名称/语义边界匹配写 world spec；AVIF 解码复用可选 `@jsquash/avif`/系统 avifdec，不写入仓库依赖）；`make-world-demo.mjs --embed-mip-cache` 可选生成带 VTCM 示例世界（默认 golden 不变）。
- **量化（本机 2026-12-22，Node v22.24.0 / `@jsquash/avif@2.1.1`，`tmp/` 不入库）**：1K AVIF 小样 335,284 B → VTC1 3,670,272 B + VTCM 1,223,592 B（批量约 1.7–1.8 s，多次运行 1.69–1.79 s 计时波动，报告记录当次精确值；PSNR vs AVIF 解码 RGBA：baseColor 34.64 / normal 51.63（平均法线角 0.121°）/ orm 42.71 / emissive 45.90 dB）；拼装 2 资产世界 VWP1 4,924,064 B（assets 24,325 / textures 3,670,272 / mipCaches 1,223,592 / padding 366）。Chrome 159 headless（1440×840，WorldDemo `?bc=1&texdec=main`）3 用例 0 console/page/validation error：静态/流式 pregen 与 auto 均 `pregenHits=4`、`workerJobs=0`、`mainThreadBlockMs=0`、`pregenBytes=1,223,592`；流式 `textureMipCacheCount=4/requests=4/bytes=1,223,592/failures=0`、`rangeRequests206=12/full200=0/failed=0`；三用例截图 PNG 字节完全一致（sha256 `1a07e2f7…`，462,653 B）。
- **测试/文档**：新增 `packages/virtual-mesh/test/worldPhaseF1060.spec.ts` 6 条（VWP1 嵌入/前缀/旧包兼容/损坏拒绝、静态加载 map/stats、pregen/auto 0 Worker 与 sync GPU 字节等价、损坏回退、流式 Range 206+二次命中、AVIF 语义推断/spec 匹配、N1/N3 重复贴图共享 VTCM 偏移 + 并发同偏移 in-flight 去重）；`docs/virtual-mesh-world.md` §16、`docs/virtual-mesh-parity-render.md` 剩余项、用户指南/测试/CI 计数同步；**未改** `world_demo.vwp1`/VWP1 旧包、许可文件、外部站点/系统设置。
- **限制/剩余**：VWP1 AVIF 直存未做（TextureTable 仍只接受 VTC1；另立分支 `feat/virtual-mesh-1060-avif-vwp1`）；ORM Cb-null 需先决定 metalness 方案（固定/拆独立贴图/保持 RGB，不擅自定）；AVIF 工具需离线临时工具链，CI 默认不运行 AVIF 解码；PSNR 为 AVIF 解码 RGBA vs VTC1 解码 RGBA（非源 PNG）。

## [Unreleased] M2 #1059 Phase F-A（低延迟跨资产引导前缀桥接，opt-in）— 2026-12-22（base `451db4a61`；Refs #1059，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：`#1059` 保持 OPEN（仍剩更深 GPU 虚拟地址/多级页表/显存回收查询、跨 span 引导缓存持久复用、旋转/非均匀缩放实例变换、跨 GPU/移动端矩阵）。详见 [virtual-mesh-streaming.md](../virtual-mesh-streaming.md) §9.7。

- **规划器**：`range-gap-planner.ts` 新增 `crossAssetGapBridge?(info)`（低延迟 `gap > maxGapBytes` 时按回调额外接受引导前缀 gap）、`WorldSliceSpan.bridgeGapBytes`、`WorldSliceSpanPlan.crossAssetBridgedSpans/crossAssetBridgedGapBytes`；回调缺失/返回 0 时与旧规划逐字节一致。
- **世界流式**：`openVwp1StreamingWorld({ crossAssetBootstrapBridge })`（**默认 false，opt-in**）；仅当 gap 完整覆盖已打开下一资产引导前缀（header+bootstrap）+ ≤2×64 B 对齐填充时合并跨资产 Range；统计 `worldCrossAssetBridgedSpans/GapBytes`，`fetchDecodePages` 结果同步返回；`WorldDemo` 支持 `?bootstrapBridge=1`（默认关闭）。
- **量化（`bootstrapBridgePhaseF.spec.ts`，双 small_16 资产、低延迟 maxGap=64、请求全部页）**：关闭 = 5 次 Range / 77,894 B；开启 = 4 次（−1 / −20%）/ 87,588 B（+9,694 B / ≈+12.45%（四舍五入；截断 12.44%）；= 下一资产引导前缀 9,601 B + 对齐填充 93 B），全部 206 / 0 failed、6 页 bit-exact；`crossAssetBridgedSpans=1`、`crossAssetBridgedGapBytes=9,694`。浏览器 A/B（Chrome 159 headless 1440×840，评估包 `world_eval.vwp1` far 视角）：on/off 均 0 console/page/validation error、截图 PNG 字节一致（sha256 `b7fbfef0…`，200,940 B）= 0 像素差异；该相机未触发桥接（`worldCrossAssetSpans=0`，触发由单测覆盖）；**浏览器 A/B 为辅助证据（head 前采集，未绑定最终 head/干净树；docs-only 修复未重跑浏览器；仅作 0 error/画面无回归辅助）**。
- **测试/文档**：新增 `packages/virtual-mesh/test/bootstrapBridgePhaseF.spec.ts` 2 条（规划器桥接边界 + 世界流式 Range 206/bit-exact/请求与字节量化）；`docs/virtual-mesh-streaming.md` §9.7 与 §9/§9.7/§10 当前口径、用户指南/测试/CI 计数同步。
- **限制**：默认关闭（低 RTT 下省 1 请求但多传引导前缀字节，按链路显式开启）；请求级合并、不做跨 span 引导缓存持久复用；未做跨机/移动端对比；未改 VWP1/贴图/许可/外部站点/系统。

## [Unreleased] M2 #1059 Phase F（跨变换实例共享：着色器侧实例变换 + 四流 GPU 共享）— 2026-12-22（base `9be7aaff4`；Refs #1059，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：Phase F 交付（**#1059 保持 OPEN**：剩余更深 GPU 虚拟地址/多级页表、大世界跨资产桥接/引导缓存复用、AVIF 直存 VWP1/AVIF→BC、跨 GPU/移动端矩阵等见 [streaming.md](../virtual-mesh-streaming.md) §9.6.4 与 §10）。
> 证据：浏览器验收 `verify-virtual-mesh-streaming-phasec.mjs --large-asset --eval-world` 运行时/测试树 head `daf8164d8…` **78/78 PASS**（含 10M+ 96/32/36 MB；`evalRealWorld` 未运行故较 Phase E2 81 少 3 项；`--eval-world` 单独运行为 33/33）；pinned report `meta.gitHead=daf8164d8f038527fa387701e188f1ef4d8b16bf`、`workingTreeDirty=false`；原最终 head `7626932de…` 相对仅 7 个 docs/benchmark 文件变化、本轮审核文档修复后新 head 相对 `daf8164d8` 同样仅 docs/benchmark 变化（运行时/测试树一致）；稳定摘要 `docs/benchmarks/1059g-streaming-cross-transform-browser.json`；逐次精确值/像素/相机哈希见 pinned `report.json`。

- **着色器侧实例变换分离**：`vmRenderUniformsStruct`/`vmShadowUniformsStruct`/`vmTriCullUniformsStruct`/`vmVisResolveUniformsStruct` 新增 `instanceTransform: vec4`（xyz 平移 + w 均匀缩放，缺省 `0,0,0,1`），render/PBR 顶点、阴影深度、Visibility depth/vis/resolve、逐三角形剔除统一按 `worldPos = localPos * (modelScale * instanceScale) + translation` 还原世界坐标；`resolveInstanceTransformVec4` 归一化输入（`quality/scale-constants.ts`）；流式 `VirtualMeshStreamingSetup` 解包不再把实例变换烘焙进 `vertexPos`（簇球/误差仍按实例变换）。
- **四流 GPU 共享**：`GPU/shared-gpu-page-pool.ts` 的 `dedupeDecodedStreams` 扩展到 vertexPos/vertexNormal/indices/payload（布局 `sharedVertices/sharedIndices/sharedPayload`，`planAndEvict` 对可共享页不预留容量，共享块引用计数在最后一个引用淘汰/释放时按共享记录归还 arena；新增统计 `sharedStreamVertexBlocksSaved/sharedStreamVertexBytesSaved`）；`VirtualMeshStreamingSetup` 跳过共享流写入与 `arenaUploadBytes`；`VirtualMeshWorldDemo` HUD/回读校验更新（`verifySharedGpuPageContent` 期望资产局部字节并返回 `storedAssetLocal/instanceTransform`）。
- **量化**：评估包（`world_eval.vwp1` 5,976,448 B / sha256 `3c142f16…`，3 资产/4 实例/4 贴图，64 MB，不入库）四流共享 **usedBytes 口径** 13,678,592 → 9,741,312 B（省 **3,937,280 B / 28.78%**）；**uploadBytes 口径** 13,665,280 → 9,728,000 B（同样省 **3,937,280 B / 28.81%**）（idx+payload 470 块 1,925,120 B + 顶点流 393 块 2,012,160 B）；`citadel_128#0/#1` 根页四流共用块（`vertexBlockStart=1/vertBase=256/indexBlockStart=1/payloadBlockStart=1`，第二实例 `byteSize=0`）、真实 GPU 回读 0 mismatch、去重开关静态帧 0 px；流式（着色器实例变换+四流共享）vs 静态整包（CPU 烘焙）同相机 `afcd4dd7…` 强差异 **3,264 px / 0.2698%**（meanAbsDiff 0.3986）、0 error；评估包网络 29×206/2,042,750 B、`worldPlanCalls=7`、Worker 17×206/0 回退/主线程 0 ms；10M+ `citadel_1024`（62,818,296 B / sha256 `d003add9…`）96 MB 收敛 2,394.1 ms、32 MB 预算 LOD 收敛 2,815.5 ms（0 淘汰 / 63×206 / 7,917,232 B）、36 MB 收敛 2,534.3 ms（0 淘汰 / 68×206 / 8,233,993 B）、32/36 vs 96 MB 强差异 2.0424%/1.7425%（相机 `f6d5859d…` 一致）、0 error；以上仅证明**流式收敛、驱逐与资源节省回归通过**，不外推整体渲染性能无回退；内存释放口径：共享池自有资源已释放（`residentPages=0`、`owners=0`、`usedBytes=13,312 B` 仅剩哑页块），设备侧剩余约 25.5 MB 由引擎 View 管线/绑定组缓存持有，整机无泄漏未由本次单次快照证明。
- **测试/文档**：新增 `packages/virtual-mesh/test/crossTransformSharing.spec.ts` 4 条；`streamingPhaseE2.spec.ts` 共享池用例更新为四流复用；`verify-virtual-mesh-streaming-phasec.mjs` 加强 `evalWorld.gpuDecodedDedupe`（四流/回读/0 px）并新增 `evalWorld.shaderTransformMatchesStatic`；更新 [streaming.md](../virtual-mesh-streaming.md) §9.6、[user-guide.md](../virtual-mesh-user-guide.md)、[tests.md](../virtual-mesh-tests.md)、[CI.md](../CI.md)；未复制 VM 代码，无新依赖/无大资产入库。

## 版本与发布状态

| 项 | 当前值 |
|---|---|
| 仓库内 `packages/virtual-mesh/package.json` 版本 | `0.1.0`（M1 初始版本；**M2 Phase A 未 bump**，理由见 [release.md](../virtual-mesh-release.md) §3.1） |
| npm 发布状态 | **从未发布**（`release:dry-run` 实测为「首次发布」）；本批只做「发布就绪」，实际 `npm publish`/tag 待维护者授权（[release.md](../virtual-mesh-release.md) §4） |
| 变更记录口径 | 按「仓库版本 + 未发布变更」记录；实际发布版本由仓库 Release 流程的 tag/`--bump-all` 或维护者指定首版决定，发布时把本文件对应条目改为正式版本号并补日期/commit |

---

## [Unreleased] M2 #1059 Phase E2（核心冲刺 E：世界/流式最后缺口对齐）— 2026-12-18（Phase E2 历史快照；当前 Phase F 见上；base `e5f821168`；Refs #1059 / #1060，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：Phase E2 交付（**#1059/#1060 保持 OPEN**：剩余 `vertexPos/vertexNormal` 跨变换实例共享（需 shader 侧实例变换分离）、更深 GPU 虚拟地址/多级页表、大世界跨资产桥接/引导缓存复用、AVIF 直存 VWP1/AVIF→BC 等（全通道 BC 直传世界贴图/Worker 贴图解码已由 #1105 合入）、真实素材托管/跨 GPU·移动端矩阵见 [streaming.md](../virtual-mesh-streaming.md) §9.5.4 与 §10）。
> 证据：浏览器 `docs/benchmarks/1059f-streaming-world-planner-browser.json`（81/81 PASS：Phase E 75→81 净增 6 项 = worldPlannerRuntime×2 + assetBootstrapMerge + evalWorld.worldPlannerFallback/RuntimeCompare + gpuDecodedDedupe；逐次精确值/像素/相机哈希见 pinned `report.json`）。

### 世界/流式 Phase E2（#1059 Phase E2 + #1060 衔接，本批）

- **浏览器世界运行时接入世界级 planner**：新增 `streaming/world-page-scheduler.ts`（`createWorldPageFetchScheduler`：批窗口默认 4 ms 合并多 runtime 页请求 → `world.fetchDecodePages`/`planWorldSliceSpans`，结果按资产/页路由、同批同资产统计归首请求方）；`VirtualMeshStreamingOptions.fetchDecodePages` / `StreamingSetupDeps` / `streaming-controller` 注入入口与 `pageFetcher` 标识；WorldDemo 默认启用（`?worldPlanner=0` 回退 `asset.fetchDecodePages`），`waitStreamingConverged` 并发驱动全部 runtime。评估包：4/4 收敛、0 error、主线程 0 ms、`worldPlanCalls=6 / worldPlannedSpans=16 / worldMergedSpans=10（55 slice）/ worldDedupedPages=39 / worldRequestedPages=151`；网络 **28×206 / 1,939,755 B** vs `?worldPlanner=0` **34×206 / 2,362,012 B**（省 6 次 / 422,257 B / 17.88%，同相机、静态帧 0 px）。
- **跨资产 span 合并 + 资产引导合并**：`planWorldSliceSpans({ crossAssetMerge })` 增加 `segments/assetIds/crossAsset/crossAssetSpans/crossAssetSlices`（按 gap/maxSlices/maxBytes 合并不同资产相邻 span）；`world.fetchDecodePages` 跨资产 span 主线程一次 Range + `prefetchedSlices` 路由各资产 Worker 解码（跳过重复 Range，`mainThreadDecodeMs=0`）；`OpenVwp1StreamingOptions.bootstrapMergeMaxBytes`（低层默认 0，WorldDemo 64 KiB）：目标资产总字节/跨度 ≤ 上限时一次 Range 取回资产区跳过逐资产 header/rest Range；world_demo 3 资产→1 Range（28,933 B）省 5 次请求（`bootstrapSavedRequests=5`；本 head 实测 8×206，**13×206 为 Phase E 历史归档基线，非本 head 同轮 A/B**）。边界：低延迟 VWP1 资产间间隙含下一资产引导前缀（约 9.31 KiB（9,537 B，约 9.5 KB）> 64 B），评估包 `worldCrossAssetSpans=0`，单测以显式 gap 覆盖跨资产 span。
- **同资产不同变换实例 GPU 解码流去重**：`SharedGpuPagePoolOptions.dedupeDecodedStreams` + 适配器 `shareKeyPrefix` / `VirtualMeshStreamingOptions.sharedGpuDecodedShareKey`：同 `assetId#pageId` 的 indices/payload 与实例变换无关，后续 owner 复用已分配块与偏移（`sharedIndices/sharedPayload`），不重复占显存/上传；共享块引用计数在最后引用释放时归还；`vertexPos/vertexNormal` 仍按实例独立（实例变换烘焙进 vertexPos）——**Phase E2 当时口径；Phase F 已扩展为 vertexPos/vertexNormal/indices/payload 四流共享（见本文件 Phase F 条目）**。评估包 A/B：usedBytes 10,584,064 vs 11,804,672（省 **1,220,608 B / 10.34%**）、uploadBytes 10,570,752 vs 11,791,360（同额），`sharedStreamPages/Hits=40`、298 块；真实 GPU 回读 0 mismatch、静态帧 0 px；`?dedupeDecoded=0` 回退。
- **真实 2K PBR 世界包**：本地 DamagedHelmet（CC-BY-4.0，VTC1 14,680,320 B，不入库）世界贴图 4×206 / `textureLoadMs` 合并 #1105 后世界贴图默认 Worker 解码约 0.2–0.5 s 量级（不同 run：合并前主线程路径 clean-head 529.2 ms（781ff903a）/ 合并后首次 clean-head 241.2 ms（a663c0291）/ 上一最终 head pinned 253.6 ms（4c697d6a5）；本次最终 head 逐次精确值以 pinned report 为准）；Worker fetch 6×206 / 0 回退、主线程几何解码 0 ms、2/2 收敛、0 error。
- **测试/文档**：新增 `packages/virtual-mesh/test/streamingPhaseE2.spec.ts` 5 条；`verify-virtual-mesh-streaming-phasec.mjs` 新增 6 项检查（81/81 PASS）；更新 [streaming.md](../virtual-mesh-streaming.md) §9.5、[world.md](../virtual-mesh-world.md)、[user-guide.md](../virtual-mesh-user-guide.md)、[tests.md](../virtual-mesh-tests.md)、[benchmarks/README.md](../benchmarks/README.md)；本地评估世界包与真实素材不入库、DamagedHelmet CC-BY-4.0 署名注明。
## [Unreleased] M2 #1060/#1061 核心冲刺 E2（上传/压缩收尾）— 2026-12-18（base `e5f821168`；Refs #1060 / #1061，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：上传/压缩最后缺口收尾（**#1059/#1060 保持 OPEN**：剩余 AVIF 直存 VWP1、ORM Cb-null、跨 GPU/移动端矩阵等见 [parity-render.md](../virtual-mesh-parity-render.md) §9.5 与 [world.md](../virtual-mesh-world.md) §15）。
> 证据：`docs/benchmarks/1061e2-parity-upload.json`（16/16 Demo checks + 8/8 世界 checks；`scripts/verify-virtual-mesh-upload-phasee2.mjs`）；pinned `pr-screenshots` `1061f/` 与 `1061f-world/`（commit-pinned raw 见 PR 正文）；本机 `tmp/` 不入库。

### 上传/压缩 E2（本批）

- **贴图 Worker 池**：新增 `GPU/texture-worker-{runtime,pool,types}.ts` + `texture-worker.ts`（延迟创建/无模块级副作用）：`mip-chain`（VTC1 BC mip 重编码，与主线程逐字节一致）、`decode-vtc1`、`decode-image`（AVIF/PNG）；Transferable 返回、主线程零阻塞；Worker 不可用/异常按任务回退主线程并保留统计。
- **BC mip 默认 Worker / 可切 sync / 离线预生成 VTCM**：`prepareVtc1Texture`/`loadPbrMaterialFromUrls` 新增 `mipMode: auto|worker|sync|pregen`（示例 `?mip=`）；`createVtc1GpuTextureData` 接受外部 `mipChain`+`mipSource`；新增 `format/vtc1-mip-cache.ts`（`buildVtc1MipCache`/`parseVtc1MipCache`，`VTCM` 容器头+载荷 CRC/源匹配校验）与 `tools/vgm-offline/vtc1-mip-cache.mjs`、`pack-textures.mjs --mip-cache`；`?mip=pregen` 拉取 `<url>.mip` sidecar，缺失/损坏回退 Worker/同步。2K VTC1 4 通道加载验收区间：Worker 0.2–1.5 s / 预生成 0.04–0.7 s vs 同步 0.7–3.5 s（canonical `timingBounds`；pinned 原始值见 report；主线程 mip 阻塞 Worker/预生成 0 vs 同步非 0）；sidecar 4,893,608 B；三者渲染像素 `diffPixels=0`、GPU 字节 19,573,512 B 与纹理显存 59,660,104 B 一致。
- **贴图 Worker 解码 + AVIF 上传中转优化**：`VirtualMeshTextureLoader` 默认用共享贴图 Worker 池解码 AVIF/PNG 与 VTC1 RGBA8 回退（`?texdec=main` 对照）；`loadVirtualWorldAsset`/`openVwp1StreamingWorld` 新增 `useTextureWorker`/`textureWorkerPool`；`createPixelsTextureData` 新增 `reuseBuffer` 免 2K×4 通道 67,108,864 B 拷贝。2K AVIF Worker 4/4、主线程解码调用 0 ms、与主线程解码像素 `diffPixels=0`、纹理显存 129,565,081 B 一致。
- **世界贴图全通道 BC 直传**：`LoadedVirtualWorld.textureBytes` / `Vwp1StreamingWorld.textureBytes` + `createPbrMaterialFromVtc1Bytes`；WorldDemo `?bc=1`（默认 RGBA8 像素基线不变，需 `texture-compression-bc`；`?bc=0` 回退）静态与 `?streaming=1` 流式均 4/4 BC 直传（BC1/BC5/BC4x3 + ORM 拆分 + Worker mip、materialId 缓存）；本地真实 2K 世界包：BC vs RGBA8 强差异 0.4148%（5,017 px，全画布口径）、Worker vs 同步 `diffPixels=0`、流式贴图 4/4 Worker 解码 + 4×206/14,680,320 B（0 失败/0 整包）。
- **测试/文档**：新增 `textureWorkerPhaseE2.spec.ts` 5 条（合并 #1106 后本包 51 文件 374 passed + 4 skipped）；`virtualMeshParityVerify.mjs` 16/16（新增 3 项 E2）；新增 `scripts/verify-virtual-mesh-upload-phasee2.mjs`（8/8）；更新 `virtual-mesh-world.md` §15、`virtual-mesh-parity-render.md` §9、`benchmarks/README.md`、`virtual-mesh-tests.md`、`docs/CI.md`。
- **剩余**：AVIF 直存 VWP1/AVIF→BC 离线转码、ORM Cb-null、VWP1 内嵌离线 VTCM、10M+ 本批未重跑、跨 GPU/移动端矩阵（#1063/#1065）。
## [Unreleased] M2 #1059 Phase E（核心冲刺 D）— 2026-12-18（base `1332e16ec`；Refs #1059 / #1060，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：Phase E 主体交付（**#1059/#1060 保持 OPEN**：剩余不同资产单 span 合并/资产引导合并、更深 GPU 虚拟地址/显存与同资产不同变换 GPU 页/上传去重、AVIF 直存 VWP1/AVIF→BC 等、真实素材托管/AVIF 默认、跨 GPU·移动端矩阵等（历史条目；全通道 BC 直传世界贴图/Worker 贴图解码已由 #1105 合入）见 [streaming.md](../virtual-mesh-streaming.md) §9.4.4 与 §10）。
> 证据：浏览器 `docs/benchmarks/1059e-streaming-phasee-browser.json`（75/75 PASS：Phase C/D 回归 + 10M+ 96/32/36 MB 对照 + 世界评估包/同资产多实例 A/B/真实 2K PBR 世界包；检查净增 12 项 = evalWorld 8 + realWorld 4，63→75）；pinned 证据目录 `pr-screenshots` `1059e/` 作者清单合计 23 文件（约 7.7 MB；`report.json`/`run.log` 逐次字节变化，精确字节数以 PR 正文/pinned 证据 commit 为准）（6 张新增 Phase E PNG + 15 张 Phase C/D 回归 PNG = 21 PNG + report.json + run.log；核心 pinned 文件逐项核验，回归 PNG 为更早提交沿用/按次更新）；截图本机 `tmp/vm-streaming-phasee/` 不提交仓库。

### 流式/世界路径 Phase E（#1059 Phase E + #1060 衔接，本批）

- **HTTP/2 gap planner（RTT 自适应）**：新增 `streaming/range-gap-policy.ts`（`resolveRangeGapPolicy`：低延迟 `h2-parallel` gap≤64 B/max 192 KiB、中延迟 8 KiB/320 KiB、高延迟 24 KiB/384 KiB；显式 `rangeMergeGapBytes` 覆盖为静态 256 B/8/512 KiB）与 `slice-source` EWMA RTT 记录（主线程 + Worker `noteFetchMs`）；统计 `rangeRttMs/rangeRttSamples/maxGapBytes/maxBytes/gapPolicyMode/gapRttTier/gapPolicyAdaptive`；`openVwp1StreamingWorld` 默认开启（显式 gap 时自动静态）、`openVgcStreamingAsset`/`VirtualMeshStreamingOptions` 可选 `rangeGapAdaptive`、WorldDemo `?rangeGap=0` 静态回退。
- **桥接间隙缓存**：合并 span 内未请求的完整间隙 slice 随 206 响应写入 slice LRU（`bridgedSlices/gapBytesFetched/bridgedCacheHits`），后续 0 Range 命中；200 整包回退不桥接。**本批浏览器世界评估场景 `bridgedSlices=0`（间隙未命中，不把 20 span/94 slice 或共享收益归因于桥接缓存）；单测覆盖高 RTT 桥接与 0 Range 命中**。
- **世界级跨 slice 缺口规划（`world.fetchDecodePages` API + 单测；浏览器世界运行时未接入）**：新增 `streaming/range-gap-planner.ts`（`planWorldSliceSpans`：按 `(assetId, sliceIndex)` 去重、首次请求顺序优先级、逐资产 span 合并、全局优先级排序）；`world.fetchDecodePages` 改用世界级规划（缓存/根页任务在前、跨 slice 合并任务经 Worker 内 fetch/main 回退），`Vwp1WorldDecodeResult` 与 `Vwp1WorldStreamingStats` 新增 `plannedSpans/mergedSpans/mergedSlices/gapBytes/dedupedPages/requestedPages/requestedSlices/world*` 等字段。**Phase E 时边界（历史；已由 Phase E2 关闭）**：Phase E 时浏览器世界运行时（`streaming-controller.ts` 直调 `asset.fetchDecodePages`）尚未接入世界级 planner，report 全部场景世界级计数为 0；**20 span/94 slice 是资产级 `mergedRangeRequests/mergedSlices`**；Phase E2（本文件顶部条目）已把运行时接入 `world.fetchDecodePages`/`planWorldSliceSpans`。
- **同资产多实例共享流式资产**：`VirtualMeshStreamingOptions.disposeAssetOnDispose`（默认 true）；WorldDemo 默认同资产多实例复用同一流式资产（共享 slice LRU/解码页缓存/Worker 解码/在途去重，世界统一释放；`?shareAssets=0` 回退每实例副本）；**P2-2 统计口径**：共享收益以浏览器 `network/instanceShare` 口径为准（跨运行 shared 约 40–45 vs unshared 约 44–48、省约 1–8 次/约 92.7 KB/约 2.9%–3.0%，逐次以 pinned report 为准）；`world.stats()` 仅主 `streamingWorld`（不含 `extraStreamingWorlds`），WorldDemo `getStreamingSnapshot().extraWorlds` 上报额外世界统计，验收 report 的 `worldStatsReconciliation` 对账（primary + extraWorlds = combined = network，`matchesNetwork=true`），unshared `worldStats` 主 world 值不作为该收益独立佐证；同资产不同变换实例的 GPU 页/上传去重仍未做（实例变换在 CPU 解包烘焙，如实标边界）。
- **真实 2K PBR 经 VWP1/world streaming 评估**：本地 DamagedHelmet（CC-BY-4.0）2K 四通道转 VTC1 打包 `world_real_eval.vwp1`（不入库）：世界贴图 4×206 / 14,680,320 B / 峰值并发 4 / `textureLoadMs` 约 0.5 s 量级；**Phase E 历史边界（#1105 合并前）**：VWP1 仍为 VTC1 通道，当轮世界贴图 `decodeVtc1` 主线程、AVIF 直存/BC 直传/Worker 贴图解码当轮未做；#1105 已补齐 Worker 贴图解码与全通道 BC 直传，剩余 AVIF 直存 VWP1/AVIF→BC 等。
- **量化与测试**：世界多 slice 评估包（`citadel_128`×2 + `citadel_256` + `small_16`，64 MB）4 runtime 收敛 / 网络约 40–45×206 / 资产级合并约 20 span / 90–96 slice（Phase E 时未接入世界级 planner，Phase E2 已接入）/ Worker 约 27–33×206 0 回退 / 主线程解码 0 ms / `bridgedSlices=0`（桥接缓存本场景未命中）；同资产多实例 A/B 网络约 44–48→40–45 次、节省约 1–8 次 / 约 92.7 KB（约 −2.9%～−3.0%，以 `network/instanceShare` 口径为准）、静态帧强差异 0 px、GPU 池 327 页/21,404,672 B 一致；新增 `streamingPhaseE.spec.ts` 5 条（P3 加固 RTT 档位断言与前置资产断言）；`verify-virtual-mesh-streaming-phasec.mjs` 新增 `--eval-world/--eval-real-world` 检查净增 12 项（evalWorld 8 + realWorld 4，63→75；75/75 PASS）；10M+ 条件限定：96 MB 收敛（约 160×206 / wire 约 15.3–15.5 MB / 0 回退 / 主线程 0 ms / evictions 约 9–15，pinned 精确值见 report）；32 MB 仅 budgetLod on 收敛（64×206 / 7,917,191 B / 0 淘汰；baseline 与 admission-only 不收敛）；36 MB 预算 LOD 收敛（约 65–70×206 / wire 约 8.2–8.4 MB / 0 淘汰）；画质强差异比例 2.0424%/1.7425%（总差异 10.9472%/10.6565%，meanAbsDiff 1.0794/0.94）；`virtual-mesh` **49 文件（45 passed + 4 skipped）/ 364 passed + 4 skipped（368）**，全仓 **491 文件（487 passed + 4 skipped）/ 5,249 passed + 5 skipped（5,254）**（合并 master #1104 核心冲刺 C 后本机 Windows 全量，CI Linux 以实际 run 为准）。
- **文档/许可**：更新 [streaming.md](../virtual-mesh-streaming.md) §9.4/§10/§11、[world.md](../virtual-mesh-world.md)、[user-guide.md](../virtual-mesh-user-guide.md)、[tests.md](../virtual-mesh-tests.md)、[CI.md](../CI.md)、[benchmarks/README.md](../benchmarks/README.md)；本地评估世界包与真实素材不入库，DamagedHelmet CC-BY-4.0 署名注明。

## [Unreleased] M2 #1059 Phase D — 2026-12-17（base `2fed6f6d8`；Refs #1059，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：Phase D 主体交付（**#1059 保持 OPEN**：剩余更深 GPU 虚拟地址/显存、同资产不同变换页面去重、真实 1K/2K 素材/AVIF 默认、world 跨 slice 合并/HTTP/2 gap planner、跨 GPU·移动端矩阵等见 [streaming.md](../virtual-mesh-streaming.md) §9.3.4 与 §10）。
> 证据：浏览器 `docs/benchmarks/1059d-streaming-phased-browser.json`（63/63 PASS，含 Phase C 回归 + 10M+ `citadel_1024` 96/32/36 MB 对照 + 画质静态帧对比）与 `docs/benchmarks/1059d-streaming-phased.csv`；截图仅在本机 `tmp/vm-streaming-phased/`（不提交仓库，PR 按 AGENTS §18.3 记录/上传 `pr-screenshots`）。

### 流式加载 Phase D（#1059 Phase D，本批）

- **Worker 内 fetch + 多段合并 Range**：worker 协议 `fetch-decode-slices` / `decoded-fetched-slices` + `probeFetch` 能力握手；`decode-worker-runtime` 复用 `createHttpRangeSource`（206/Content-Range/total/重试/200 整包语义）与 `decodeVgcSliceRange`；`worker-decode-pool` 新增 `fetchDecodeSliceSpan`/`supportsWorkerFetch` 与 `workerFetch*` 统计；`slice-source` 新增 `planSliceSpans`/`fetchSliceBundle`（默认 gap ≤256 B、≤8 slice、≤512 KiB 合并）；`streaming-loader` 主线程解析相对 URL 为绝对 URL 后交给 Worker，Worker 不可用/失败回退主线程拉取（`workerFetchFallback`），控制器按合并 slice 批次并发；世界包选项/日志/统计透传。实测 10M+ 96 MB：Worker 约 156–163×206（0 回退）、合并多 slice span（精确值见 pinned report）、Range 约 160 次（Phase C 477 次）、wire 约 15.4–15.5 MB、主线程解码 0 ms（逐次精确值见 pinned report）。
- **预算感知 LOD / 阈值降级**：控制器 `budgetLod`（`estimateDemandPagesForScale` = CPU 参考 `cullReference`+`planResidencyForSelection` 按倍率缓存；先外推再二分求「需求页估算 ≤ 容量×targetFill(0.9)」最小阈值倍率；运行时 `cull uniform` 阈值 = 场景阈值 × `budgetLodScale`，阈值变更当轮不拉旧缺页、等下一帧反馈；低占用连续 60 轮才回落）；运行时/示例默认准入开启且预算 ≤48 MB 时启用（`?budgetLod=1/0`、`?budgetLodMaxScale=`；96 MB 默认不开保持 Phase C 口径）；统计 `budgetLodEnabled/Scale/TargetPages/EstimatedPages/Upgrades/Downgrades/Frames/AwaitingFrame`。10M+ 32 MB：由需求约 1,290 > 465 槽未收敛 → **收敛约 1.3–1.7 s / 阈值 3.485× / 需求约 290–300 / 驻留 448/465 / 淘汰 0 / Range 64 次 / wire 7.92 MB / 主线程解码 0 ms**；36 MB 约 1.3–1.7 s 收敛（阈值 3.142× / 淘汰 0 / Worker 约 66–67×206 / wire 约 8.2–8.3 MB）；32 MB 准入-only 对照仍如实未收敛（淘汰约 40–45 / Range 约 150 次 / 约 11.5 MB）；画质 32/36 MB vs 96 MB 同相机静止帧强差异约 2%（逐像素统计见 pinned report）。
- **测试/证据/文档**：新增 `packages/virtual-mesh/test/streamingPhaseD.spec.ts` 5 条（预算 LOD/分片规划/主线程合并 Range/Worker fetch bit-exact/Worker fetch 失败回退）；`verify-virtual-mesh-streaming-phasec.mjs` 扩展 32/36 MB 预算 LOD 与画质对照检查（63/63 PASS）；更新 `docs/virtual-mesh-streaming.md` §9.3/§10、`virtual-mesh-world.md`、`virtual-mesh-user-guide.md`、`docs/benchmarks/README.md`。合并 master #1102 渲染冲刺 A（GTAO/2048² 阴影/真实 PBR+AVIF）后，合并树 `virtual-mesh` **48 文件（44 passed + 4 skipped）/ 356 passed + 4 skipped**，全仓 **489 文件（485 passed + 4 skipped）/ 5,237 passed + 5 skipped（5,242）**（CI Linux 以实际 run 为准）。

## [Unreleased] M2 #1059 Phase C — 2026-12-17（base `adecce56e`；Refs #1059，`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）

> 状态：Phase C 主体交付（**#1059 保持 OPEN**：剩余 32 MB 需求 > 容量不收敛/LOD 降级、更深 GPU 虚拟地址/显存、跨 GPU·移动端矩阵、Worker 内 fetch/多段合并 Range 等 carry-over 见 [streaming.md](../virtual-mesh-streaming.md) §9.2.4 与 §10）。
> 证据：浏览器 `docs/benchmarks/1059c-streaming-phasec-browser.json`（42/42 PASS，含 10M+ `citadel_1024` 96 MB 默认自适应 ring 收敛 + 32 MB 准入/基线对照；meta 含 `gitHead`/`workingTreeDirty`/环境/命令）、基准 `docs/benchmarks/1059c-streaming-phasec.{json,csv}`；截图仅在本机 `tmp/vm-streaming-phasec/`（不提交仓库，PR 按 AGENTS §18.3 记录/上传 `pr-screenshots`）。

### 流式加载 Phase C（#1059 Phase C，本批）

- **跨 runtime 统一 GPU 4 KB 页池（核心）**：新增 `GPU/shared-gpu-page-pool.ts`（`createSharedGpuPagePool`/`recommendSharedGpuStreamShares`/`createSharedGpuPagePoolAdapter`）；按 M1 单 `vertBase` 约束把 vertexPos（4 KB 块=256 顶点）/vertexNormal（同顶点块号，缓冲=pos/4）/indices（4 KB 块=1024 u32 词）/payload 映射到统一 GPUBuffer 组，多 runtime/多资产共享同一预算与块分配；页实际字节块分配、确定性 LRU（跨 owner、跳过 pinned/引用/受保护）、`acquire/releaseRefOwner` 引用计数、块回收复用、`onUpload/onEvict` 接线；`VirtualMeshStreamingOptions.sharedGpuPool/sharedGpuOwnerId`，`VirtualMeshStreamingSetup` 共享视图与块偏移 `vertBase/indexBaseWord` 装配，运行时统计/内存分项 `sharedGpuArena/sharedGpuPoolBytes/sharedGpuUsedBytes/sharedGpuOwnerUsedBytes/sharedGpuPoolOwners`；保留无共享回退（不传池 / WorldDemo `?sharedGpu=0`）。浏览器实测（3 资产 WorldDemo 8 MB）：统一池真实缓冲 8,383,488 B vs 3 runtime 独立 arena 25,215,876 B（省 66.75%），3 owner 根页真实 GPU 回读逐字节 0 mismatch、布局块不重叠、与独立 arena 渲染逐像素一致（strongDiff 0）、dispose 后页块归零无逻辑泄漏；citadel_128 Node 基准统一池 138 页 vs 固定 129 槽（+6.98%，同页省 6.96%；口径边界：Phase B 逻辑合并池 153 页/+18.6%，GPU 真实分缓冲 4 KB 取整/流分区后收敛）。
- **feedback ring 大场景自适应/上限**：`computeFeedbackRingPolicy`/`growFeedbackRingSize`：缺省自适应初始 `nextPow2(totalClusters×0.125)` 夹在 `[min, maxSize=65536]`、容量 `min(max, nextPow2(totalClusters))`；ring+`feedbackCount` 合并单次回读（256 B 对齐偏移）；截断按 `feedbackCount` 检测自动扩容（至少翻倍至容量上限）并在容量用尽时 CPU 需求并集补全；显式 `feedbackRingSize` 固定模式保留；`VirtualMeshStreamingOptions.feedbackRingAdaptive/MinSize/MaxSize/feedbackOverflowCpuBlend` 与统计 `feedbackRingCapacity/feedbackRingOverflowFrames/feedbackRingExpansions/feedbackMaxFeedbackCount/feedbackCpuBlend*`。citadel_1024 默认初始 32768/容量 65536（旧默认 2048 每帧丢 16,332/18,380 条 = 88.86%），96 MB 不传 `ringSize` 收敛 2.62 s / 477×206 / wire 15.26 MB / 主线程 0 ms / overflow 0 / maxCount 19,168。
- **32 MB 低预算准入/背压/可见集保护**：控制器 `admissionControl`（可见需求保护/淘汰冷却/按簇数与页优先级准入/每轮配额/安装保护/统计）；`StreamingDemo` 16–48 MB 默认开启（`?admission=1/0`、`?admissionCooldown=`、`?admissionMaxRequests=`），`WorldDemo ?streaming=1` ≤48 MB 默认开启（`?admission=0/1`）；10M+ 32 MB 实测：基线淘汰 10,222 / Range 4,684 / wire 124.36 MB / deferred 8,588 → 准入后淘汰 **45（−99.56%）** / Range **330（−92.95%）** / wire **11.51 MB（−90.75%）** / deferred 36,853 / 覆盖率 0.358，**仍如实未收敛**（需求 1,296 > 465 槽）；Node 2 MB 模型淘汰 608→0、请求 640→32。
- **共享 decode pool**：`createSharedWorkerDecodePool`（`createWorkerDecodePool` 超集）+ worker 协议/运行时按 `assetId` 多资产状态 + `bindAsset(assetId)` 句柄；`openVwp1StreamingWorld` 缺省世界级共享池（3 资产共享 4 Worker，比较独立 3×4=12 −66.7%）、`sharedWorkerPool` 跨世界/重复实例复用、句柄释放不销毁池、Worker 不可用/初始化失败降级主线程；世界统计 `decodePoolShared/Mode/WorkerCount/AssetCount/TotalJobs`。Worker 内 fetch 未做（Phase D 已补，见上）。
- **世界贴图并行 Range**：`OpenVwp1StreamingOptions.textureConcurrency`（默认 4；1 顺序兼容）并行 `loadAllTextures` 并发受控/失败收敛/统计 `textureLoadMs/texturePeakConcurrent/textureConcurrency`；浏览器实测并发 4 峰值 4 / 请求 4 / 字节 57,600 / 10.8 ms vs 顺序峰值 1 / 同请求字节 / 15.9 ms（本地小贴图仅量级参考）；`VirtualMeshWorldDemo ?texConcurrency=`。
- **测试/证据/文档**：新增 `packages/virtual-mesh/test/streamingPhaseC.spec.ts` 9 条 + `streamingPhaseCEdge.spec.ts` 12 条（共 21 条常规测试）+ 默认 skip `streamingPhaseCBench.spec.ts`；新增 `scripts/verify-virtual-mesh-streaming-phasec.mjs`（42/42 PASS，报告 meta 含 `gitHead/workingTreeDirty/命令/环境/adapter`）、`scripts/bench-virtual-mesh-streaming-phasec.mjs`、`docs/benchmarks/1059c-streaming-phasec-browser.json`/`1059c-streaming-phasec.{json,csv}`；Phase B 浏览器脚本回归 35/35 PASS（无大资产）；更新 `virtual-mesh-streaming.md` §9.2/§10/§11、`virtual-mesh-world.md`、`virtual-mesh-user-guide.md` §7/§12、`virtual-mesh-tests.md` §13。
## [Unreleased] M2 #1064 Phase B — 2026-12-17（base `adecce56e`；PR Refs #1064，Draft/发布就绪、未对外发布）

> 状态（**Phase B 2026-12-17 历史快照，已被 Phase C 取代**）：docsify 文档站源内容与配置就绪（发布就绪、未对外发布）；#1064 **保持 OPEN**（负责人 2026-12-17 决定暂不发布 npm/不推 tag/不做外部站点发布）；`@feng3d/virtual-mesh` 仓库版本仍 `0.1.0` 未发布 npm；`packages/feng3d.com` 2020 快照与 `pages.yml` 未改。

### 文档站（#1064 Phase B，本批）
- **docsify 文档站源 `docs-site/`**：`index.html`（`basePath: './docs'`、`loadSidebar`/`loadNavbar`/`coverpage`/`mergeNavbar`/`auto2top`/`noEmoji: true`、搜索 `paths:'auto'` + placeholder/noData/maxAge/depth、浅色 `vue.css` + 深色 `dark.css`、三插件）、`_sidebar.md`（40 链接，覆盖快速开始/用户指南/迁移/流式/编码/世界/画质/编辑器/测试/CI/CI 矩阵/基准/阈值/发布说明/文档站/changelog/架构/示例）、`_navbar.md`、`_coverpage.md`、首页 `README.md`（快速开始/运行示例/本地构建预览校验/测试命令/6 个公开示例链接/Phase B/C 已合并能力/已知边界与 Phase C 剩余/发布流程不发布）、`assets/docs-site.js`（深色主题切换 + 上一页/下一页分页 + 页脚）、`assets/docs-site.css`（封面/导航/主题/分页/深色适配）。
- **单一来源构建 `scripts/build-docs-site.mjs`**：从仓库 `docs/**` 同步到产物 `docs/`（58 源 Markdown 页面 → 产物 59 页 + 104 资产；`docs/README.md` 输出为 `docs-center.md`，站点首页由 `docs-site/README.md` 生成）；确定性链接改写（docs 树内 `.md` → docs 根相对路由、图片保留相对路径、仓库其他文件/非 md/目录 → GitHub blob/tree URL；本次重写 632、外链化 279）；复用 `packages/feng3d.com/libs` docsify 运行时；生成子目录 `_sidebar.md`/`_navbar.md` 副本消除嵌套路由 404；产物 `tmp/docs-site-dist/` 不入库、不部署。
- **校验 `scripts/check-docs-site.mjs`**：静态（必需产物/配置/同步/manifest/站内链接/导航覆盖/首页章节/6 示例链接/D 盘路径 0）、`--browser`（本地 127.0.0.1 静态服务 + headless：封面/首页/18 关键页/侧边栏 40 链接/6 DOM 示例链接/搜索/深色主题/分页/0 console·page·failed 请求/6 张 1440×900 截图）、`--online`（6 个 GitHub Pages 公开示例地址 GET 200）、`--serve`、`--report-json`、`--screenshots`。本机实测 **静态 PASS + headless PASS（18/18）+ 示例链接 6/6 200**。
- **内容同步**：新增 [virtual-mesh-docs-site.md](../virtual-mesh-docs-site.md)；更新 [virtual-mesh-user-guide.md](../virtual-mesh-user-guide.md)（发布/文档边界、文档站入口与索引）、[virtual-mesh-migration.md](../virtual-mesh-migration.md)（Phase B/C 已合并边界：编辑器主视口虚拟几何/共享深度光照阴影/宿主 Range 206/导入到项目/资源浏览器；§5.1–§5.3 标注为 Phase A 历史复跑，当前 36 文件/251 通过 + 3 skip）、[virtual-mesh-release.md](../virtual-mesh-release.md) §12、[docs/README.md](../README.md)、根 `README.md`。
- **CI/门禁**：`.github/workflows/ci.yml` 的 `virtual-mesh-e2e` job 新增文档站静态 + headless 构建校验步骤（复用已安装 Playwright chromium；不访问外部示例链接、不部署/不发布）；`pages.yml` 未改；`scripts/check-docs-links.mjs` `SKIP_PATHS` 增加 `docs-site`（docsify 根相对路由由 `check-docs-site.mjs` 校验）。
- **证据/边界**：headless 截图 6 张 + 报告上传 `pr-screenshots/1064b/`（PR 正文 commit-pinned raw 内嵌）；无运行时/测试/许可文件/发布字段改动；**未 npm publish/未推 tag/未对外部署文档站**（待授权）。

---

## [Unreleased] M2 #1060 Phase C — 2026-12-17（base `8aa96d820`；PR #1095 Refs #1060，审核修订后 OPEN/Ready）

> 状态：Phase C 部分/主体交付（`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布）；**#1060 保持 OPEN**（剩余项与 AC-1/AC-2/AC-3 逐条状态见 [world.md](../virtual-mesh-world.md) §13.8）。
> canonical 基准：`docs/benchmarks/1060c-assets-bench.{json,csv}`（`runId=1060c-2026-12-17T09:10:35.879Z`、`gitHead/measuredCodeCommit=dac0a92a5`、`workingTreeDirtyAtRun=false`、无本机绝对路径）；fuzz：`docs/benchmarks/1060c-fuzz-report.json`；GPU 证据：`pr-screenshots/1060c/report.json`（`gitHead=dac0a92a5`、Chrome 159.0.8154.60 headless、1440×840 DPR=1、adapter nvidia/ampere）。

### 贴图/GPU/资产管线 Phase C（#1060 Phase C；审核 P1-1/P2-1..P2-4 修订）
- **VTC1 GPU 直传与完整 mip 链**：新增 `src/format/vtc1-mip.ts`（mip 链生成/BC1·BC4 运行时重编码/box 下采样/显存口径纯函数）与 `src/GPU/texture-upload.ts` 升级：`resolveVtc1GpuFormat`、`uploadVtc1ToGpuTexture` 支持 `BC1_RGB → bc1-rgba-unorm(-srgb)`、`BC5_RG → bc5-rg-unorm`（`requiresNormalReconstructZ`）、`BC4X3_RGB → 3 × bc4-r-unorm`、RAW/无 BC 回退 `rgba8unorm(-srgb)`；默认上传完整 mip 链（level 0 复用原 payload，level ≥1 CPU 重编码；sRGB 线性平均 / normal 向量平均），`generateMipmaps:false`/`mipLevels` 可控；新增 `textures/formats/baseGpuBytes/gpuByteLength/mipLevelCount/mipGenerated/mipMs` 统计；修复压缩格式 `writeTexture` `copySize` 块对齐（2×2/1×1 mip 按 4×4 对齐）。1K 4 张直传完整 mip 4,893,448 B vs RGBA8 回退 22,369,616 B（4.57×，省 17,476,168 B）；独立 WebGPU 渲染验收 27/27 PASS、0 validation error（直传 vs 回退 PSNR baseColor 35.17 / normal 51.32 / ORM 43.69 / lit 36.11 dB，mip 33.31 vs no-mip 23.15 dB）。
- **程序化 1K/2K PBR 贴图**：`pbr-procedural.mjs` >128 启用分辨率自适应细节倍频（128 输出不变）；`pack-textures.mjs --size` 支持到 2048；1K/2K 4 通道 VTC1 合计均为 RGBA8 的 21.88%（4.57×），PSNR 42.46–77.89 dB、法线角 0.03°/0.00°（max 2.07°/1.27°）；1K 编码/解码 451.794/134.877 ms、2K 1,503.529/539.329 ms；生成 854.287/6,521.618 ms；大资产只写 `tmp/`；限定为程序化素材。
- **AVIF/WTX1 互转与评估**：新增 `tools/vgm-offline/wtx1.mjs`（与 VM WTX1 布局兼容的 1 请求多贴图包：`buildWtx1Bundle`/`parseWtx1Bundle`/`verifyWtx1Structure`，mime 0/1/2/3 + 扩展 16 VTC1）与 `tools/vgm-offline/avif-interop.mjs`（VTC1↔PNG 纯 JS 编解码、VTC1↔AVIF 经可选 `@jsquash/avif` libavif 1.0.1 WASM 或系统 `avifenc/avifdec`——**不写入仓库依赖**；BT.709 4:4:4 `subsample:3`（实测 0/1/2 为色度下采样、3 才是 4:4:4）、quality 62/66/58/62、normal Cb-null、ORM 全 RGB；CLI `--probe/--vtc1-to-png/--png-to-vtc1/--vtc1-to-avif/--avif-to-vtc1/--pack-wtx1/--unpack-wtx1/--verify-wtx1`）。1K AVIF 53,709 B（68.34× 小于 VTC1、编码 6,199.308 ms / 解码 393.087 ms=2.91× VTC1）、2K 95,334 B（153.99×、解码 2.15× VTC1）；WTX1 1K 8 条目 3,724,237 B（pack 19.135 / parse 8.505 / verify 8.446 ms）；AVIF→VTC1 1K baseColor 11,156→524,352 B（verify true、PSNR 42.48 dB）；VM 照片级数字标为不可直接对比。
- **VWP1 贴图去重/复用**：`buildVwp1` 默认按 sha256 共享相同贴图 blob 偏移（`dedupeTextures:false` 关闭；仅 `savedBytes>0` 写 manifest `dedupe`，`world_demo.vwp1` 92,480 B/sha256 不变）；`loadVirtualWorldAsset` 按 blob 偏移只解码一次并共享对象，新增 `textureUniqueCount`/`textureUniqueStoredBytes`/`textureDedupeSavedBytes`；1K 世界 7 条目→4 唯一，文件 5,774,144 → 3,676,992 B（−36.3% / −2,097,152 B；dedupeStats saved 2,097,344 B）；打包 447.958 ms、verify 21.570 ms、runtime parse 13.319 ms。
- **VMR3 元数据优化（canonical 口径）**：运行时 `decodeVmr3` 4 路解码展开（`citadel_1024` 解码中位 **31.517→23.851 ms / 1.32×**，9 次原始数组见 JSON；`citadel_128` 0.691→1.545 ms / 0.45× 非加速，元数据仅 56 KB 受 JIT/调度双峰影响；格式/字节/校验不变）；`encodeVmr3({blockSize:'auto'})`/`encodeVgc1({vmr3BlockSize:'auto'})`/`pack-vgc1 --vmr3-block-size auto` opt-in 取最小（`citadel_128` 元数据 −1,098 B、总包 1,254,817→1,253,729 B；`citadel_1024` 元数据 −3,214 B、总包 62,818,296→62,815,096 B）；默认 16384 与 Phase A/B golden 字节兼容；parseVgc VMR3 额外 21.018 ms（1024）。
- **测试/fuzz/基准/证据（审核修订）**：新增 `packages/virtual-mesh/test/texturesPhaseC.spec.ts` 10 条、`pbr.spec.ts` 更新 4 条；fuzz 扩至 6 目标且每目标加入合法语料变体 + VTC1 保留字节良性变异，`--iterations 2000 --seed 1060` 实测 accepted 516/rejected 1484/failures 0，分目标 accepted/total：VGC1 76/334、VMR3 49/334、VTC1 96/333、VWP1 49/333、WTX1 151/333、PNG 95/333（入库 `1060c-fuzz-report.json`）；基准/GPU/fuzz 报告写入 gitHead/dirty/命令/环境字段并脱敏本机路径；GPU 视口 1440×840、报告含 Chrome 159.0.8154.60/UA/adapter nvidia-ampere（不写未入库的具体 GPU 型号）；新增 `scripts/bench-virtual-mesh-textures-phasec.mjs`（`docs/benchmarks/1060c-assets-bench.{json,csv}`，含 `prototypeComparison` 与口径分级）与 `scripts/verify-virtual-mesh-textures-phasec.mjs`（headless Chrome WebGPU 27/27 PASS）；`vm-asset-pipeline.mjs` 新增 Phase C 64² VTC1→WTX1 3 项检查。
- **文档**：[virtual-mesh-world.md](../virtual-mesh-world.md) §13（含 AC-1/AC-2/AC-3 与 Phase C 分项状态、口径分级）、[virtual-mesh-codec.md](../virtual-mesh-codec.md) §13、[virtual-mesh-user-guide.md](../virtual-mesh-user-guide.md) §13、[virtual-mesh-tests.md](../virtual-mesh-tests.md) §11、[benchmarks/README.md](../benchmarks/README.md) Phase C 条目。
- **Phase C 剩余**：真实/照片级 PBR 素材来源许可与托管、AVIF 默认运行时/离线发布链路决策、引擎 PBR `Texture` 对象可选 BC 直传与 mip 预生成/Worker 分摊、VMR3 更强建模与免重组直解、VWP1 实例旋转/非均匀缩放/同实例多材质、流式分片/页边界端到端验证（#1059/#1063）、跨 GPU/移动端矩阵与 CI 端到端（#1063/#1065）、与 VM 同资源 1:1 AVIF 对照（#1075）。
---

## [Unreleased] M2 #1062 Phase C — 2026-12-17（base `8aa96d820`；PR Refs #1062）

> 状态：编辑器侧 Phase C 补全，**#1062 保持 OPEN**（剩余：流式跨运行时共享 GPU 页池/DAG 驻留、与场景阴影图完全共享/多光源、大资产编辑器基准、Android 真机等；与 #1059C/#1061C/#1063/#1064 分工）；`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布 npm。

### 编辑器集成 Phase C（#1062 Phase C，本批）
- **主视口 overlay 与场景深度/光照/阴影统一**：`ViewLogic.depthTexture` 暴露主 pass 深度纹理（`depth24plus-stencil8`）；`EditorView` 把主深度作为 `overlayDepth` 传给每个虚拟几何运行时，overlay shade/fullscreen pass 以 `depthLoadOp:'load'` 复用同一场景深度并写回深度（永不清理场景深度；遮挡剔除路径写深度、`depthCompare:'less'`），与场景网格互相遮挡且多虚拟几何组件按深度正确遮挡。新增 `virtualMeshSceneLighting.ts` 从场景方向光/环境色/阴影开关提取光照（世界光方向取反并经组件世界旋转逆变换到局部空间），`createVirtualMeshRuntime` 新增 `setLighting()`（动态同步并递增 revision）、`lighting` 统一用于 Lambert/PBR/阴影/后处理；主视口统一传 `pbrMaterial`（4 通道 1×1 共享纹理的默认材质）、`shadows`、`postProcess`、`preserveBackground`；场景方向光/强度/环境色或组件旋转变化实时同步。
- **多组件共享资产实例缓存**：新增 `logic/shared-asset-cache.ts`（lazy-init 缓存，并发加载去重，租约引用计数，`parsed/geometry/baseline/stats` 复用；同 typed array 经 `@feng3d/webgpu` 缓冲缓存共享 GPU 缓冲；失败重试/条目清理/统计）；`createVirtualMeshRuntime` 新增 `sharedAssetCache/sharedAssetKey` 与 `getSharedAssetInfo()`，`dispose()` 释放租约。编辑器主视口所有组件启用共享缓存；实测 `citadel_128` 双组件 `loads=1/hits=1/uniqueGeometryBytes=8,144,896/savedGeometryBytes=8,144,896`，第二组件 `loadMs=0`；禁用/删除/重新启用引用计数与缓存条目生命周期实测通过。
- **资源浏览器缩略图网格 / 右键导入 / assetId 间接引用**：`ProjectView.vue` 新增网格/列表切换、项目虚拟几何资产缩略图网格（SVG 缩略图/元数据/assetId）、右键菜单（导入/刷新/复制 assetId）与隐藏文件输入/工具栏导入；`virtualMeshBrowser.ts` 纯函数映射缩略图；`EditorAsset.importVirtualMeshFiles` + `virtualMeshImport.ts` 批量导入（逐文件错误隔离）并把描述登记为 `VirtualMeshAssetFile`（`.meta` 持久化 assetId）；`importVirtualMeshToProject` 写入确定性 `assetId`；`VirtualMeshAsset` 支持仅 assetId 引用（assetUrl 可空但两者皆空仍非法）；`virtualMeshProject.ts` 新增 `resolveVirtualMeshAssetId`（`ReadRS.rs` 注入 / 宿主 `.meta.guid` + 描述内 assetId 扫描，重命名跟随 `.meta`）与 `resolveVirtualMeshAssetReference`（assetId 命中/缺失回退 assetUrl 告警/两者皆无 missing），`resolveVirtualMeshRuntimeReference` 支持 `assetId:<id>` 令牌；主视口控制器新增 `resolveAssetReference`、条目快照 `assetId/resolvedVia/resolutionWarning`、缺失资源 error + 回退网格；OAV/面板匹配支持 assetId。
- **主视口异步 GPU 统计回读与 HUD**：控制器按节流（默认 500 ms，首次立即）异步 `readGpuStats()`（防重入/代次丢弃/失败不崩溃），快照新增 `gpuStats/gpuStatsAt/gpuStatsPending/gpuTimeMs/frameMs`（独立 `passCount` 修正）/`sharedAsset`/`overlayDepthShared`/`shadows`，聚合 `sharedAssetCache/sceneLighting/sharedTextureCount/gpuStatsReadbacks`；面板 Phase C 区块展示异步回读簇/三角/剔除率/LOD/阴影/三角剔除、帧时、共享缓存与引用计数、解析警告。
- **预览设备统一**：新增 `editorWebGPU.ts` 统一 `initEditorWebGPU`（能力检测/失败原因/无效设备销毁）；`EditorView` 新增 `waitForWebGPU()`/`webgpuError`；预览 `ensureWebGPU` 先等待主视图共享设备（`deviceSource='editor'`），无主视口/失败才自建（`'own'`，dispose 只销毁自建且幂等）；快照/调试 API 暴露 `deviceSource`。
- **测试/验收/文档**：新增 6 文件 25 条单测（`phaseCSharedCache`、`virtualMeshSceneLighting`、`editorWebGPU`、`virtualMeshViewportPhaseC`、`virtualMeshProjectPhaseC`、`virtualMeshBrowser`）；新增 headless 验收脚本 `scripts/virtual-mesh-editor-phasec-verify.mjs` **48/48 PASS**（0 pageerror/0 console error/0 失败请求，lastError=null）；Phase B 57/57 回归通过；12 张 headless 截图与 `report.json` 仅存 `tmp/` 并按 AGENTS.md §18.3 上传 `pr-screenshots`；文档 [virtual-mesh-editor.md](../virtual-mesh-editor.md) §4.3/§4.7/§6.5/§7–§10、[README.md](../README.md)、[virtual-mesh-tests.md](../virtual-mesh-tests.md) 同步。
- **已知剩余**：流式（VGC1）路径仍每运行时独立 GPU 页池/arena（共享打开后的资产对象/Range 缓存，未共享 GPU 页池）→ #1059 Phase C；虚拟几何阴影用自有 1024² 阴影贴图按场景光参数重绘，未直接采样 feng3d 场景阴影图/多光源/IBL → #1061 Phase C；编辑器设备未请求 `timestamp-query`，`gpuTimeMs` 为 null（HUD 显示 CPU `frameMs` + 异步 `readGpuStats`）；大资产/Android/几何缩略图离屏渲染缓存 → #1063/#1064/#1061C。

---

## [Unreleased] M2 #1061 Phase B — 2026-12-17（base `9dbfe57fc`；PR Refs #1061）

> 状态：Phase B 主体交付，**#1061 保持 OPEN**（Phase C 剩余：共享 ForwardRenderer 阴影图集/cubemap IBL、MSAA/FXAA、间接 dispatch/可见表分块、Android 真机矩阵、10M+ 流式自动门禁）；`@feng3d/virtual-mesh` 版本仍 `0.1.0` 未发布 npm。

### 画质 Phase B（#1061 Phase B）
- **PBR 材质/贴图完整整合**：`shaders/tsl/pbr.ts` 升级 Cook-Torrance 金属度-粗糙度 BRDF（GGX NDF + Smith-Schlick G + Schlick F）+ triplanar 法线（normalScale）+ alphaCutoff + occlusionStrength + 半球环境光/解析环境高光；`VirtualMeshPbr.ts` 新增 `createPbrMaterialFromTextures`/`createPbrTextureChannel`/`createSolidPbrTextureData`/`resolveVirtualMeshLighting`/`buildPbrUniformValues`/`buildPostUniformValues`/`summarizePbrTextureBytes`，`createVtc1TextureData` 默认生成 mip 链；运行时新增 `pbrMaterial` 动态切换 `setPbrMaterial`、光照配置 `lighting`、`getPbrMaterial`；`VirtualMeshWorldDemo` 按 VWP1 实例 `materialId` 解析各自材质。
- **阴影/后处理/天空盒最小统一**：新增 `quality/shadow.ts` + `shaders/tsl/shadow.ts` + runtime `VirtualMeshShadow` pass（1024² depth32float + `sampler_comparison` PCF 3×3 + 纹素归一化偏置，修复 VM #9 世界绝对偏移；0.1×/1×/10× 尺度不变）；新增 `shaders/tsl/postprocess.ts` + `tonemap.ts` + runtime `VirtualMeshPostProcess` pass（`rgba16float` HDR 目标 → 曝光/ACES/Reinhard/sRGB + `src-alpha` 混合；`postProcess:false` 片元内联同公式，开/关 maxDiff ≤2/255）；`preserveBackground` 保留主 pass 背景/天空盒；边界：未共享 ForwardRenderer 阴影图集/cubemap IBL、无 MSAA/FXAA。
- **逐三角形剔除 + 间接绘制**：新增 `shaders/tsl/triCull.ts`（reset/cull/finalize compute，7 storage）+ `quality/tri-cull.ts`（CPU 参考/统计解析/对比/uniform/显存纯函数）+ `pbrTri` 顶点路径（`DrawIndirect`：3 顶点 × 可见三角形数，`visibleTris` 记录 `clusterId<<7|triIndex`）；128 资产可见三角形 88,727→49,371（−44.36%，背面 37,530/微三角 1,826），阈值 0 画布 0 差异、0.25 px² 23 px（0.0019%）；10M+ 1,017,816→421,616（−58.58%，overflow 0）；10M+ GPU≈CPU（阈值边界 8 个舍入差/0.0008%）。
- **移动端/Android 兼容**：`quality/mobile-compat.ts` 15 项检查（新增 BC 直传/回退、PBR 采样、阴影、后处理、逐三角形剔除、画质档位）+ `recommendQualityProfile()` low/medium/high 档位 + `selectTextureUploadPath()`；桌面全链路实测 pass 13/warn 2/fail 0、建议 `high`；无真机如实标注。
- **10M+ 验收**：`citadel_1024.vgc`（62,818,296 B / 12,582,912 源三角形 / 226,443 簇 / 11,708 页，不入库）headless Chrome 静态加载 ~8.5–9.1 s；Lambert vs PBR 强差异 13.44%、阴影差异 2.81%、遮挡开/关选中簇差=最终剔除 11,323 且画布 1 px tie-break、逐三角形剔除 58.58%；0 error。
- **测试/文档/验收**：新增 `test/qualityPhaseB.spec.ts` 21 条 + `shaders.spec.ts` 反射存储计数扩至 27 模块 + `quality.spec.ts` 移动端 15 项；`virtual-mesh`（合并 #1059 Phase B 后）34 文件 / 239 条（236 passed + 3 skipped 基准 spec），覆盖率 文件 57/60、语句 80.6 / 分支 74.7 / 函数 87.6 / 行 83.0（`docs/CI.md` §1.3）；新增 `virtualMeshQualityPhaseBVerify.mjs`（20/20 PASS，128 + 10M+）；Phase A 50/50、WorldDemo 20/20 回归；文档 `virtual-mesh-quality.md` §16–§21、`virtual-mesh-world.md` §12、`virtual-mesh-user-guide.md` §8、`virtual-mesh-tests.md`；示例 `VirtualMeshDemo` 新增 `?pbr=1&shadows=1&tricull=1&post=0&preservebg=1&baseline=0&tricullpx=&tricullcap=` 与 `__vm` 新 API；`VirtualMeshWorldDemo` 阴影默认开（`?shadows=0` 关）。
- **修复（流式画质参数）**：`VirtualMeshWorldDemo` 流式分支原先未向 `createVirtualMeshScene` 传 `shadows/postProcess/triangleCulling`，`?streaming=1&shadows=1&tricull=1` 静默丢失；现静态/流式共用 `WORLD_SCENE_OPTIONS`，`getSnapshot()` 返回实际场景参数、新增 `getRuntimeStates()` 回读 GPU 阴影/剔除统计；`verify-virtual-mesh-streaming-phaseb.mjs` 新增 A2 场景（流式+阴影+逐三角形剔除：3 runtime 生效、收敛、0 error、阴影画面对照与静态同参数对照；本地无 10M+ 资产 35/35 PASS，含 10M+ 52/52）；流式 `verifyTriangleCulling()` CPU 参考为明确边界（留 Phase C）。

---

## [Unreleased] M2 Phase A — 2026-12-17（合并基线 `79c7c422f`）

> 状态：M2 Phase A 各功能已合并到 master（#1059/#1060/#1061/#1062/#1063/#1065、#1064 文档就绪），**#1059–#1065 均保持 OPEN**（Phase B/C 未完成）；`@feng3d/virtual-mesh` 仍为仓库版本 `0.1.0`、未发布到 npm。

### 流式加载与页缓存（#1059 Phase A，合并 commit `b218d7ee8`）

- VGC1 HTTP Range 206 分片引导/切片（`rangeMode: 'header' | 'query'`、416/重试/取消/超时、200 整包回退）。
- Web Worker 解码池（`decode-worker.ts`/`worker-decode-pool.ts`，默认 `min(4, max(2, hc-1))`，失败/禁用降级主线程解码，bit-exact）。
- GPU 页池（`streaming-page-pool.ts`：payload/render arena、预算槽位、pinned 根页、LRU 淘汰、`deferred`/`rejected` 如实不收敛）。
- GPU feedback ring 异步回读 + CPU 参考兜底；页级 DAG 驻留（最小必要页/父页闭包/`maxPages` 截断）。
- 流式示例页 `VirtualMeshStreamingDemo.*`、Vite dev/preview Range 中间件与独立 Range 服务器 `tools/vgm-offline/range-server.mjs`、验收脚本 `scripts/virtual-mesh-streaming-demo.mjs`（28/28）、量化数据 `docs/benchmarks/1059-streaming-bench.*`。
- 修复：流式示例默认资产改相对路径（`fca76232f`）；整包静态回退 fetch 强制 `cache:'no-store'` 绕开浏览器把 206 部分响应误用于整包（`b218d7ee8`）。
- 文档：[virtual-mesh-streaming.md](../virtual-mesh-streaming.md)。

### 流式加载与页缓存（#1059 Phase B，2026-12-17，Draft PR；#1059 保持 OPEN）

- **VWP1 多资产/世界包并发 Range 流式**：`streaming/world-streaming.ts`（`openVwp1StreamingWorld`：世界前缀 2 次 Range → `parseVwp1Header`/`parseVwp1Prefix`；逐资产 Header+引导前缀 Range → `parseVgcStreaming` → 复用 `VgcStreamingAsset`（`createVgcStreamingAssetFromVgc`）；slice/贴图世界绝对偏移 Range；跨资产并发调度 `maxConcurrentSlices`、单资产错误隔离 `isolateAssetErrors`/`failedAssets`、`cancelAsset`/`cancelAll`、`rangePlan()`/`rangeLog()`/`stats()`；200 整包→`range-unsupported`、非 VWP1→`not-vwp1`）。
- **跨资产共享 4 KB 块 arena/页池**：`GPU/shared-page-arena.ts`（4096 B 块 best-fit 连续分配/释放合并/碎片/峰值统计）、`GPU/shared-page-pool.ts`（`assetId#pageId` 统一预算、按实际页字节分块、LRU 跳过 pinned/引用/保护、`acquire/releaseOwner` 多实例引用计数/回收/`sharedPageHits`、perAsset 统计）；量化 `citadel_128` 8 MB：固定 129 槽 vs 共享 153 页（+18.6%）、同页数省 15.24%、LRU 压测命中 76.5% vs 64.5%。GPU 侧统一缓冲区跨 runtime 偏移装配留 Phase C。
- **多资产多实例 DAG 驻留**：`streaming/multi-asset-residency.ts`（多根/去重/引用计数/实例释放；world_demo 3 资产×2 实例 unique 6/totalRefs 12/省重复 6/roots 3）。
- **ghost-ancestor bypass**：`dag-residency.ts` 新增 `computeGhostAncestorBypass`/`planResidencyWithGhostBypass`/`createGhostAncestorTracker`；控制器 `ghostAncestorBypass` 选项与统计（缺失祖先不阻塞、不强制拉取、后代不被错误淘汰）；量化 citadel_128 叶子页 93 vs 闭包 199、跳过 106 祖先/52.25% 块字节/3395 边/深度 7/blocked 0。
- **feedback 回读降频**：`streaming/feedback-throttle.ts`（`fixed`/`adaptive` + `idleBackoff` + `notifyActivity`）、控制器 `feedbackThrottle` 选项/统计（`feedbackSkippedReads/feedbackEffectiveIntervalFrames/adaptiveIncreases`）；模拟 40 ms/次：adaptive 12 次/480 ms（−84%）、需求发现延迟 3 帧；`notifyActivity` 0 帧；StreamingDemo `?feedbackThrottle=adaptive`/`?ghost=0`/`?ringSize=`。
- **世界示例流式集成**：`VirtualMeshRuntime` 新增 `streamingAsset` 预打开资产钩子；`VirtualMeshStreamingOptions.instanceTransform`（流式平移+均匀缩放）；`VirtualMeshWorldDemo ?streaming=1`（3 资产/4 贴图/3 实例 VWP1 流式，浏览器 13×206/0 error/与静态渲染强差异 0.266%，单资产 500 错误隔离 2/3 资产继续、流式缺失回退单资产静态）。
- **10M+ 浏览器实测与 Pages Range**：`verify-virtual-mesh-streaming-phaseb.mjs` 40/40 + `bench-virtual-mesh-streaming-phaseb.mjs`（JSON/CSV）；本地 `citadel_1024.vgc`（62,818,296 B / sha256 `d003add9…` / 12,582,912 源三角 / 11,708 页；临时复制测后删除不入库）headless Chrome：96 MB + `ringSize=32768` 收敛 1.86 s / 482×206 / wire 15.39 MB（24.5%）/ 命中 93.0% / 主线程解码 0 ms / ghost 21,510 祖先；32 MB 压力预算 465/465 槽、16,643 淘汰、13,500 deferred、如实未收敛；主站 Pages `.vgc`/`.vwp1` Range `bytes=0-255` 均 206（2026-12-17T05:02:28Z）；Draft PR 无预览，Phase B 页面待合并部署。
- **测试**：`packages/virtual-mesh/test/streamingPhaseB.spec.ts` 12 条 + 默认 skip `streamingPhaseBBench.spec.ts`；基准 `docs/benchmarks/1059b-streaming-phaseb.{json,csv}` / `1059b-streaming-phaseb-browser.json`；文档 `virtual-mesh-streaming.md`/`world.md`/`user-guide.md`/`tests.md`。
- **Phase C 剩余**：跨 runtime 统一 GPU 4 KB 缓冲区偏移装配、大场景 feedback ring 默认容量自适应/截断检测、低预算 churn 准入控制、共享 decode pool/Worker 内 fetch、世界贴图并行 Range、跨 GPU/移动端矩阵、Draft 预览线上实测。

### 编码/压缩（#1060 Phase A，PR #1081 / merge `4fbc768ac`；前置 #1065 提交 `8683eb5c4`）

- VGC1 v1.0 压缩分片容器格式规范：Header/PageDir/SliceDir/PhysOrder/RootData/Slice、VGS1 页记录（rANS4/Order-1）、VMT3/RAW 元数据、CRC32/对齐/版本策略与错误处理（`docs/virtual-mesh-codec.md`）。
- 运行时解码器：`src/format/{vgc-format,vgc-decode,vgs1-decoder}.ts` + `loadVirtualMeshAsset` 按 magic 自动嗅探 `.vgm`/`.vgc`；公开 API `parseVgc`/`parseVgcCodebooks`/`decodeVgcRootPage`/`decodeVgcSliceRange`/`decodeVgcPage`/`decodeAllVgcPages`。
- 离线编码/校验：`tools/vgm-offline/vgc-codec.mjs`、`pack-vgc1.mjs`、`verify-vgc.mjs`（确定性输出、逐页 bit-exact 回环校验）；量化数据 `docs/benchmarks/1060-codec-bench.*`（`citadel_128` 打包 38.7% 级压缩率见文档）。
- 文档：[virtual-mesh-codec.md](../virtual-mesh-codec.md)。

### 画质进阶（#1061 Phase A，合并 commit `30b1aeb3`；PR #1084）

- Hi-Z 两阶段遮挡剔除 + 二次补洞（深度预通道、双 Hi-Z 金字塔 ping-pong、相对 NDC 偏置 + 0.5 px 保护带、保守性保证；关闭 `occlusionCulling:false` 回 M1 基线）。
- `r32uint` Visibility Buffer + 8×8 tile 分类 + 延迟材质解析最小闭环（`materialCount` 占位材质槽/派生 UV；CPU 参考对比 0 mismatch）。
- 调试可视化：`debugMode` 10 种（`shaded/cluster/lod/wireframe/normal/cavity/occlusion/hiz/visbuffer/tiles`）与 HUD/诊断/数据回读 API（`readVisibilityBuffer`/`readResolvedAttributes`/`verifyVisibilityReference`/`readHizPyramid`/`getMobileCompatReport`）。
- 小物体精度：VM #9 尺度常量审计 + 最小有效距离改相对 `0.0001 * max(modelScale, 1e-9)`（0.1×/1×/10× 实测与 CPU 参考一致）；移动端兼容评估（桌面 pass 7/warn 2/fail 0；真机未测如实标注）。
- 基础设施修复：`@feng3d/tsl` 统一语句块栈 + fragment `outputType:'u32'` + `usampler2D({textureOnly})`；`@feng3d/webgpu` `readPixels` 多字节格式回读修复（含回归测试）。
- 示例页 `VirtualMeshDemo.*` 接入遮挡/VisBuffer 调试（`?occlusion=0`/`?vis=0`/`?materials=`）、`virtualMeshQualityVerify.mjs`（50/50）。
- 文档：[virtual-mesh-quality.md](../virtual-mesh-quality.md)。

### 编辑器集成（#1062 Phase A，合并 commit `10540d081`；PR #1085）

- 纯数据 `VirtualMeshAsset`（`virtualMeshAsset*.ts`）与场景组件 `VirtualMeshRenderer`（继承 `Renderable`，`enabled`/参数/回退 `geometry`/`material`；导出 `createVirtualMeshSceneFromRenderer`/`virtualMeshRendererLogic`，导入包即注册组件）。
- 导入/导出/校验 CLI：`tools/vgm-offline/virtual-mesh-import.mjs`（复制资产、按需打包 `.vgc`、生成/校验/导出 `.virtualmesh.json`）。
- 编辑器面板 `packages/editor/src/vue-app/views/VirtualMeshView.{vue,ts}`：加载/调参/调试视图/挂载组件/簇·LOD·显存·流式状态/预览控制器与回退视图；资源类 `VirtualMeshAssetFile`（`AssetType.virtualMesh`）。
- 场景保存/加载往返、回退语义（`enabled=false`、缺资产、无 WebGPU `?vm-nowebgpu=1`、流式回退）、headless 验收 51/51（`scripts/virtual-mesh-editor-verify.mjs`）。
- 文档：[virtual-mesh-editor.md](../virtual-mesh-editor.md)。

### 测试 / 工程化（#1065 Phase A `8683eb5c4`、#1063 Phase A `79c7c422f`，PR #1086）

- 单测/不变量/边缘覆盖：`packages/virtual-mesh/test/` 当前 19 个常规测试文件 / 134 条通过 + 1 个默认 skip 基准 spec（`vgc-codec-bench.spec.ts`）；小型确定性夹具（`cube.vgm`、`small_16.vgm`、退化/非水密/空资产等）+ manifest；离线 DAG 不变量校验器与变异测试。
- e2e 视觉基线：`e2e/virtualMesh.config.ts` + `e2e/virtualMesh.spec.ts` 3 页（Demo/Metrics/Streaming，1440×840 DPR=1，阈值 0.01 无放宽，golden 清单守护）；无 GPU CI 仅严格行为层，真实 GPU 校验亮像素 ≥20000 + 像素基线 + 流式收敛/CRC/Range。
- CI：`virtual-mesh-assets`（Linux g++ + Node 22 离线资产构建/打包/校验链路，缓存）+ `virtual-mesh-e2e`（无 GPU 行为层，SwiftShader 口径如实标注）新增 job；M2 轻量基准 `bench-virtual-mesh-m2.mjs` + 22 项阈值比较器 `check-virtual-mesh-bench.mjs`（`docs/benchmarks/1063-virtual-mesh-bench-baseline.json`）。
- 跨 GPU/浏览器/Windows D3D12 验证矩阵与证据（RTX 3070 / Chrome 159 / Edge 159 / 强制 D3D12 flag / SwiftShader 行为层 / WSL 离线链路）；未验证项如实列出。
- 文档：[virtual-mesh-tests.md](../virtual-mesh-tests.md)、[virtual-mesh-ci-matrix.md](../virtual-mesh-ci-matrix.md)、[virtual-mesh-benchmark-thresholds.md](../virtual-mesh-benchmark-thresholds.md)。

### 发布就绪 / 文档整合（#1064 Phase A，本批）

- `@feng3d/virtual-mesh` 打包验证：`npm pack` 44 文件 / 165,162 B（解包 663,923 B）；临时目录安装 + esbuild 消费冒烟（183 导出、关键 API 可用）；`release:dry-run --include virtual-mesh` 打包校验通过（不发布）。
- 包元数据：仅规范 `description` 与 `repository`（GitHub + directory）；`version` 保持 `0.1.0`（未 bump，理由见 [release.md](../virtual-mesh-release.md) §3.1）；`files`/`exports`/`main`/`types`/依赖未改。
- 新增文档：[virtual-mesh-user-guide.md](../virtual-mesh-user-guide.md)（用户指南 + 文档索引）、[virtual-mesh-migration.md](../virtual-mesh-migration.md)（开关/迁移/回退与验证记录）、[virtual-mesh-release.md](../virtual-mesh-release.md)（包验证/版本策略/发布清单/站点核验/已知限制/AC）、本变更记录；更新 `docs/README.md`、根 `README.md`、包 `README.md`、示例 `README.md` 索引。
- 示例页标题清理：三个虚拟几何示例页 `<title>` 移除旧 `#1055`/`#1056`/`#1059` 表述（合并后 master 重建 Pages 生效）。
- 站点核验：GitHub Pages 主站/3 示例页/编辑器/资产/清单与 PR 预览站逐条 HTTP 实测 200；**Pages Range 206 实测通过**（`.vgm`/`.vgc` 首尾区间；`?r=` 查询在 Pages 返回 200 整包按设计回退）。
- 回退验证：`npx vitest run packages/virtual-mesh` 19 文件 / 134 条通过；无头 Chrome 对已部署主站 6 个回退场景实测（`?no-webgpu=1`×3、缺资产回退 CubeGeometry、`?streaming=0`、非 VGC 流式回退 `asset-not-vgc`）。
- 未做：**未 npm publish / 未推 tag / 未部署外部站点**；发布包未包含根级许可/第三方声明（按负责人 2026-12-16 非商用口径未新增，待维护者决定）。

### M2 Phase A 已知限制（Phase B 未完成）

- #1059：多模型/10M+ 浏览器流式实测、共享 arena/ghost-ancestor bypass、feedback 降频/低预算准入、流式 GPU 装配/Worker 入口 Node 覆盖。
- #1060：真实 PBR 贴图（AVIF/WTX1）、多资产/整站 WMT1、元数据编码优化、素材托管决策。
- #1061：逐三角形剔除/间接 dispatch、阴影/后处理/天空盒统一、真实 PBR 材质、Android 真机、`bgra8unorm-storage` 画布 usage 条件生成。
- #1062：主视口 VM pass 集成/变换/多组件/拾取、面板一键写项目资源、检查器专属控件、预览设备统一、宿主 Range 206。
- #1063：自托管 GPU 像素/基准门禁、跨 GPU/浏览器/移动端全矩阵、10M+ 跨机基准、更多视觉基线、跨机阈值稳定化。
- #1065：随机 fuzz/属性测试、更多退化/非水密/空资产/10M+ 边缘组合、新功能持续边缘覆盖。
- #1064：实际 npm 发布与版本决策、发布包许可/声明纳入决策、公开文档站同步、合并后 Pages 标题/链接复验。

---

## [0.1.0] M1 原型 — 2026-12-16（仓库版本；未发布 npm）

### 交付内容（#1052–#1058、#1069、#1075、#1076）

- #1052（PR #1066，merge `7f9fa542d`）：VM→feng3d 复用清单/架构映射（`docs/virtual-mesh-prototype.md`；78/78 文件盘点，复用 11 / 参考 40 + `report/` 25 / 重写·弃用 27；V1–V11）。
- #1053（PR #1067，merge `ff3de993f`）：离线资产管线 `tools/vgm-builder/`（C++20+OpenMP）、`tools/vgm-offline/`（`build-asset.sh`、`verify-vgm.mjs`、`pack-static-min.mjs`、贴图/打包脚本）、`docs/virtual-mesh-offline-pipeline.md`；`citadel --res 1024`：12,582,912 源三角形 → 226,443 簇/16 LOD/11,708 页/154,191,370 B（sha256 `a3c73822…`）。
- #1054（PR #1068）：`@feng3d/webgpu` 能力适配 spike（≤8 storage、indirect draw/compute、单 submit、timestamp-query 结论；`docs/virtual-mesh-webgpu-spike.md` + 示例）。
- #1055（PR #1073，merge `74bb1efa8`）：`@feng3d/virtual-mesh@0.1.0` 运行时最小闭环（`.vgm` v3/VMZ8 解码、单资产页池、compute 选层/剔除、4 桶 `drawIndexedIndirect`、TSL 最小材质/调试视图、CPU 参考/静态基线、`VirtualMeshDemo.*`、`virtualMeshVerify.mjs` 21/21；10M+ 单资产可显示；`docs/virtual-mesh-runtime.md`）。
- #1056（PR #1074）：`VirtualMeshMetricsDemo.*` 示例页与量化指标（`scripts/bench-virtual-mesh.mjs`、`docs/virtual-mesh-benchmarks.md`、`docs/benchmarks/1056-*`、`runtimeLoad.spec.ts`）。
- #1057（PR #1071）：许可与合规基础（`LICENSE-APACHE-2.0`、`THIRD_PARTY_NOTICES.md`、`check-license-compliance.mjs`、`docs/virtual-mesh-compliance.md`；按负责人 2026-12-16 非商用口径保留既有结果、后续不新增许可合规工作）。
- #1058（PR #1077，merge `fe3a696d5`）：M1 阶段报告 `docs/virtual-mesh-sprint-report.md`（①–⑥ 整合、AC 自评、VM 总体对照、风险与遗留→M2 映射）。
- #1069（PR #1070）：PR 预览按需触发 + 单示例最小构建（`scripts/preview-*.mjs`、`docs/CI.md` §8）。
- #1075（PR #1079，merge `5191f695b`；已关闭）：同资产同相机 1:1 对比（VM Studio 资产↔feng3d `.vgm` + A2 `citadel_1024`，`docs/virtual-mesh-same-asset.md`、`docs/benchmarks/1075-*`、`scripts/bench-virtual-mesh-same-asset.mjs`）。
- #1076（PR #1078；已关闭）：预览轻量资产修复（入库 `citadel_128.vgm` 2.36 MiB + `manifest.json` + `?asset=` 候选链/零 404 探测）。
- 基础设施：`@feng3d/tsl`、`@feng3d/webgpu` 的后续修复随 M2 Phase A 合并（见上）；阶段文档 15 份（`docs/virtual-mesh-*.md`）。

### M1 已知限制（当时，已映射 M2）

- 整包 fetch + 主线程同步 decode/unpack，单资产常驻约 502.96 MiB（`citadel_1024`）→ #1059/#1060。
- 仅 `.vgm` v3 VMZ8 页；VGS1/VMS1/WMT1 运行时解析未移植；真实 PBR 贴图未验证 → #1060。
- 无 Hi-Z 两阶段遮挡剔除、逐三角形剔除、Visibility Buffer/材质解析、阴影/后处理统一、PBR/贴图、移动端验证 → #1061。
- 无编辑器集成 → #1062；无完整单测/边缘覆盖 → #1065；无跨 GPU/浏览器/性能门禁与资产构建 CI → #1063。
- 无 npm 发布/版本策略/用户文档/迁移回退/示例站点文档 → #1064。
- 同资源 1:1 已由 #1075 补齐，其余多资产场景/画质指标留 M2 → #1059/#1060/#1061/#1063。

---

## Phase B/C 计划（汇总，issue 均保持 OPEN）

| Issue | 状态 | 下一步（详见各文档末尾 Phase B 映射） |
|---|---|---|
| [#1059](https://github.com/feng3d-labs/feng3d/issues/1059) | OPEN | 多资产/10M+ 流式实测、共享 arena、ghost-ancestor bypass、feedback 优化、GPU 装配覆盖 |
| [#1060](https://github.com/feng3d-labs/feng3d/issues/1060) | OPEN | 真实 PBR 贴图 AVIF/WTX1、多资产 WMT1、元数据编码优化、素材托管决策 |
| [#1061](https://github.com/feng3d-labs/feng3d/issues/1061) | OPEN | 逐三角形剔除/间接 dispatch、阴影/后处理/天空盒统一、PBR 材质、Android 真机/画布 usage |
| [#1062](https://github.com/feng3d-labs/feng3d/issues/1062) | OPEN | 主视口 VM pass、完整导入 UI、检查器控件、预览设备统一、宿主 Range |
| [#1063](https://github.com/feng3d-labs/feng3d/issues/1063) | OPEN | 自托管 GPU 像素/基准门禁、跨平台全矩阵、10M+ 基准、更多视觉基线 |
| [#1064](https://github.com/feng3d-labs/feng3d/issues/1064) | OPEN | Phase A 发布就绪/文档整合 + Phase B docsify 文档站源与本地构建/校验已就绪；待负责人授权：实际 npm 发布/推 tag、对外部署文档站（接入 `pages.yml`）、发布包许可/第三方声明与 `dist` 决策 |
| [#1065](https://github.com/feng3d-labs/feng3d/issues/1065) | OPEN | 随机 fuzz/属性测试、更多边界夹具组合、新功能持续边缘覆盖与缺口收口 |

> 历史阶段文档：`docs/virtual-mesh-prototype.md`（#1052）、`docs/virtual-mesh-offline-pipeline.md`（#1053）、`docs/virtual-mesh-webgpu-spike.md`（#1054）、`docs/virtual-mesh-runtime.md`（#1055）、`docs/virtual-mesh-benchmarks.md`（#1056）、`docs/virtual-mesh-compliance.md`（#1057）、`docs/virtual-mesh-sprint-report.md`（#1058）、`docs/virtual-mesh-streaming.md`（#1059）、`docs/virtual-mesh-codec.md`（#1060）、`docs/virtual-mesh-quality.md`（#1061）、`docs/virtual-mesh-editor.md`（#1062）、`docs/virtual-mesh-ci-matrix.md` + `docs/virtual-mesh-benchmark-thresholds.md`（#1063）、`docs/virtual-mesh-same-asset.md`（#1075）、`docs/virtual-mesh-tests.md`（#1065）。索引见 [virtual-mesh-user-guide.md](../virtual-mesh-user-guide.md) §11。

---

## 下次变更如何记录

1. 在 `[Unreleased]` 下按「功能/修复/文档/破坏性变更」追加条目，注明关联 issue 与 PR/commit；
2. 实际发布时：把 `[Unreleased]` 改为 `[x.y.z] — YYYY-MM-DD`（与 `packages/virtual-mesh/package.json` 版本/发布 tag 一致），更新顶部「版本与发布状态」表与 [release.md](../virtual-mesh-release.md) §3；
3. 同步更新 [用户指南](../virtual-mesh-user-guide.md) 与 [迁移回退说明](../virtual-mesh-migration.md)（若开关/API/回退行为变化），并跑 `node scripts/check-docs-links.mjs`。

---

## 未发布 · M2 #1060 Phase B（2026-12-17）

- 新增 VTC1 PBR 贴图容器（BC1/BC5/BC4x3/RAW）+ 离线 `pack-textures.mjs` / `vtc1.mjs` / `pbr-procedural.mjs` + 运行时 `decodeVtc1` / `createVtc1TextureData` / `uploadVtc1ToGpuTexture`；4 通道 128×128 程序化贴图 262,144→57,600 B（21.97%，4.55×），PSNR 34.24/41.68/44.35/35.17 dB、法线角 1.11°。
- 新增 VWP1 多资产世界包（内嵌 VGC1 + VTC1 + 材质/实例 + 确定性 manifest）+ `pack-vwp1.mjs` / `verify-vwp1.mjs` / `make-world-demo.mjs` + 运行时 `parseVwp1` / `parseVwp1Prefix` / `resolveVwp1SliceRange` / `loadVirtualWorldAsset` / `loadVirtualWorldWithFallback`；示例世界 92,480 B（基准短 manifest 口径 92,096 B）、基准运行时加载中位 7.31–7.37 ms。
- VGC1 v1.1 新增 `metadataCodec=3 VMR3` 元数据熵压缩：citadel_1024 元数据 3,620,922→2,445,359 B（−32.47%），总包 41.50%→40.74%；相对 M1 VGS1+VMS1(gzip) 偏差 +3.05%→+1.16%；v1.0 输出逐字节兼容（sha256 不变）。
- 示例页 `VirtualMeshWorldDemo.{html,ts}` + headless 验收脚本 `verify-virtual-mesh-world-demo.mjs`（20/20）；fuzz 脚本 `fuzz-virtual-mesh-codec.mjs`（300 次确定性，0 failure）；新测试 VTC1/VWP1/VMR3/PBR/基准 spec；基准 `docs/benchmarks/1060b-assets-bench.{json,csv,svg}`；文档 [virtual-mesh-world.md](../../docs/virtual-mesh-world.md) 与 [virtual-mesh-codec.md](../../docs/virtual-mesh-codec.md) §12。
