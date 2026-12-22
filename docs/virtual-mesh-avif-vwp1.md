# 虚拟几何 VWP1 AVIF 直存设计（#1060 Phase F-B，2026-12-22；设计已合并，实现状态见 §6）

> 状态：**设计（Phase 0，2026-12-22；已随 PR #1113 合并 master）**；本文件是 master 上的设计与验收口径，实现/证据见 PR #1118。关联交付：PR #1111（#1060 Phase F-A，VWP1 内嵌离线 VTCM + AVIF→VTC1(BC) 批量链路，已合并 master `1d3e556`）。相关背景见 [virtual-mesh-world.md](./virtual-mesh-world.md) §16、[virtual-mesh-parity-render.md](./virtual-mesh-parity-render.md) 与 [virtual-mesh-tests.md](./virtual-mesh-tests.md)。

## 1. 目标与非目标

- **目标**：VWP1 世界包可选**直接存储 AVIF 贴图字节**（wire 体积接近 AVIF 原文件，省去 Z 时代 VTC1(BC) 3.67 MB/4×1K 与内嵌 VTCM 1.22 MB 的传输），保留既有 VTC1 + 内嵌离线 VTCM（#1060 Phase F-A）作为默认/兼容路径；`pack-vwp1` 可按 spec 选择每张贴图 `vtc1`（默认）或 `avif`（新 opt-in）。
- **非目标（本轮不做/不擅改）**：
  - **ORM Cb-null 固定金属度（#212 决策已实现，opt-in）**：负责人 2026-12-22 选定「固定金属度」（默认 metalness=0、每材质 scalar 覆盖、不新增独立 metalness 贴图）；**默认仍 RGB ORM（BC4x3 保留 metalness B）**，仅显式 `--orm-cb-null`/ORM BC5_RG 两通道启用；无逐像素 metalness（金属/非金属混合与金属锈蚀细节丢失，不宣称视觉无损）；工具/pack/verify/运行时/量化见 [virtual-mesh-world.md](./virtual-mesh-world.md) §16.6；本设计无论存储 VTC1 还是 AVIF 都不改 ORM 默认。
  - 不做 VWP1 内 AVIF 的 GPU 硬件压缩（WebGPU 无 BC7/硬件 AVIF 采样）；AVIF 直存是**存储/传输格式**，运行时解码后仍是 RGBA8（后续可评估浏览器端 AVIF→BC 转码或 WebCodecs 硬件解码加速）。
  - 不改 `world_demo.vwp1` 既有 golden、不改旧包字节、不 npm publish/不推 tag、不引入新 npm 依赖（AVIF 解码用浏览器原生 `ImageDecoder`/`createImageBitmap`；离线工具仍用可选 `@jsquash/avif` 或系统 avifdec）。
  - 不改 #1059 流式轨道文件语义（`range-gap-planner.ts` 等），避免与 #1059 虚拟内存文件冲突；共享的 `world-streaming.ts` 只做小范围贴图加载分支。

## 2. 格式扩展（VWP1 1.x 兼容、旧包逐字节不变）

现状：VWP1 Header（256 B）+ manifest JSON（`f3d-vwp1-manifest/1`）+ 二进制 AssetTable/TextureTable/MaterialTable/InstanceTable + 64 B 对齐 blob（assets `.vgc`、textures `.vtc1`、mipCaches VTCM）。`Vwp1TextureEntry` 含 `id/offset/length/crc32/sha256/width/height/encoding/semantic/colorSpace/flags/rawBytes/payloadBytes` 与可选 `mipCache`（[vwp1-format.ts](../packages/virtual-mesh/src/world/vwp1-format.ts)）。

**推荐扩展（方案 A，binary TextureTable 布局不变）**：

- `Textures[i]` 仍是同一条目布局：**68 B 固定区 + id（u16 idLen 前缀）**（与 [vwp1-format.ts](../packages/virtual-mesh/src/world/vwp1-format.ts) 的 `cur += idLen + 68` 一致；字段 `offset/length/width/height/encoding/semantic/colorSpace/flags/rawBytes/payloadBytes/...` 与顺序不变），仅新增一个 `encoding` 枚举值：`4 = AVIF`（现有 VTC1 编码值保持不变；旧包的 encoding 不会命中 4）。
- `offset/length` 指向 blob 区中该 `.avif` 文件的原始字节（64 B 对齐，`rawBytes = payloadBytes = length`）；`width/height` 从 AVIF 容器 `ispe`/`av1C` 读取或取 manifest 校验值；`crc32/sha256` 为 AVIF 原始字节校验；`semantic/colorSpace` 语义与 VTC1 一致（0=baseColor、1=normal、2=orm、3=emissive；0=sRGB、1=linear；normal 为 linear）。
- `manifest.format` 保持 `f3d-vwp1-manifest/1`；含 AVIF 条目时 Header `minor` 升为 **1**（`VWP1_MINOR=1`，仅当存在 encoding=4 时；纯 VTC1 世界仍写 minor=0，输出逐字节不变）。旧 reader 对 minor=1 明确拒绝（不误读、不崩溃），新 reader 支持 minor≤1。
- manifest 的 `textures[i].avif = { offset, length, width, height, crc32, sha256, colorSpace, semantic, hasAlpha?: boolean, av1Profile?: number }` 摘要：**`encoding=4` 时 manifest 摘要必需；VTC1 条目不得带 `avif` 摘要**，作为冗余摘要供快速 Range 规划/校验。**权威来源是二进制 TextureTable 条目**：摘要存在时必须与权威条目字段逐项一致（offset/length/width/height/crc32/sha256/colorSpace/semantic；hasAlpha/av1Profile 若写也必须与容器解析一致），不一致时 `parseVwp1`/`parseVwp1Prefix`/`verifyVwp1Structure` 一律拒绝；`pack-vwp1` 也拒绝生成不一致摘要（摘要可由工具从条目/容器生成，但不覆盖条目）。
- **校验顺序定稿**（`pack-vwp1` 生成时同样执行，保证不产出违反顺序的包）：
  1. **Header/版本**：magic/版本检查；`minor ∈ {0,1}`；`minor=1` 当且仅当包内至少含 1 个 `encoding=4` 的 AVIF 条目；`minor=0` 的包出现 AVIF 条目、或 `minor=1` 的包没有任何 AVIF 条目 → 拒绝；`minor>1` 拒绝。纯 VTC1 世界必须 `minor=0`（输出逐字节不变）。
  2. **表与条目边界**：TextureTable 按 **68 B 固定区 + id（u16 idLen 前缀）** 逐项读取，校验表长度/对齐/id 合法与 entry 数量。
  3. **每条目 encoding 与互斥**：`encoding` 必须是已知 VTC1 编码或 `4=AVIF`；若 `encoding=4`：必须存在合法 `textures[i].avif` 摘要（manifest 缺失则拒绝），且 **`mipCache` 必须缺席（AVIF 与内嵌 VTCM/mipCache 互斥，存在即拒绝）**；若为 VTC1 编码：manifest 不得带 `avif` 摘要，`mipCache` 按 #1060-A 既有规则可选。
  4. **blob 范围/完整性**：entry 指向的 blob `offset/length` 64 B 对齐、在文件范围内、CRC32/SHA256 匹配；AVIF 条目检查容器 `ftyp`/`avif` 品牌与 `ispe`/`av1C` 尺寸/profile 合法（完整解码仍由浏览器/工具负责）；`verifyVwp1Structure` 在 1–4 全部通过后做结构/容器/摘要校验。
  5. **manifest 摘要一致性（仅 `encoding=4` 的 AVIF 条目；VTC1/无 `avif` 摘要条目不走本步）**：最后逐项比对 `textures[i].avif` 与权威二进制条目（不一致 → `parseVwp1`/`parseVwp1Prefix`/`verifyVwp1Structure` 拒绝）；`encoding=4` 缺摘要与 VTC1 带摘要均已在前一步拒绝。
  6. `pack-vwp1` 校验同一顺序并拒绝把 AVIF 字节写入 VTC1 条目或反之、拒绝 AVIF 与 mipCache 同时存在或 minor 与 AVIF 条目不一致的包。
- 备选方案 B（仅 manifest 声明、不进 TextureTable）：不推荐，因 `parseVwp1` 运行时需同时读 manifest 与表并可能破坏 Range 稀疏解析；方案 A 对旧包与现有 `parseVwp1Prefix` 最小侵入。

## 3. 离线打包与工具链

- `tools/vgm-offline/pack-vwp1.mjs`：spec 贴图支持 `{ id, format: 'vtc1' | 'avif', file: 'xxx.avif' | 'xxx.vtc1', width?, height?, semantic?, colorSpace? }`；`format` 缺省为 `vtc1`（保持现有 spec 与 golden 不变）；新增布尔开关 `--avif-direct` 可把缺省改为 avif（仅 spec 未显式指定 format 时）；AVIF 模式跳过 VTC1 编码/`--embed-mip-cache`（两者互斥，若同时指定应报错）。
- 新辅助 `tools/vgm-offline/avif-vwp1-meta.mjs`（纯 Node，无外部依赖）：解析 AVIF `ftyp`/`meta`/`ispe`/`av1C` 取宽高/色彩/位深/profile，校验 64 位长度与基础结构；`pack-vwp1` 与 `verifyVwp1Structure` 复用，避免引入二进制依赖。
- `tools/vgm-offline/avif-set-to-vtc1.mjs` **保留**（AVIF→VTC1/BC 批量、PSNR 量化、world spec 生成）；新增可选 `--copy-avif-to-world-spec`（或独立脚本）把同一批 AVIF 直接挂为 `format:'avif'` spec，便于同一世界做 VTC1 vs AVIF 直存 A/B。
- `make-world-demo.mjs`：可选 `--avif-direct`（默认 golden 不变）。
- manifest 写入 `textures[i].avif` 摘要；工具报告 `meta.{gitHead,workingTreeDirty,command,node,platform,arch}`、相对路径、不含 CPU/内存等硬件字段（沿用 #1060-A 脱敏口径）。

## 4. 运行时加载与解码

- `parseVwp1`/`parseVwp1Prefix`：暴露 `Vwp1TextureEntry.encoding=4` 与可选 `avif` 摘要；`getTextureMipCacheBytes` 对 AVIF 条目返回 null；Range 规划（`planWorldSliceSpans`/`openVwp1StreamingWorld`）对 AVIF 贴图计划**完整字节 Range**（无法部分解码，除非后续支持渐进式/缩略图），进入 `textureRangeBytes`/`textureRangeRequests` 统计，不进入 VTCM mipCache 统计。
- `loadVirtualWorldAsset` / `openVwp1StreamingWorld` 的 `loadTexture(id)`：若入口 encoding=4 → 取回 AVIF 字节（静态整包取 blob 切片；流式 Range/并行队列）→ 解码：
  - 浏览器：优先 `ImageDecoder`（WebCodecs，`type: 'image/avif'`、`preferAnimation:false`），不可用回退 `createImageBitmap(new Blob([bytes], {type:'image/avif'}))` → `ImagePixels`（RGBA8）。
  - Node/无 DOM 环境：测试通过注入 `decodeAvif?: (bytes, meta) => Promise<ImagePixels>` 或明确抛 `AVIF_DECODE_UNAVAILABLE`（不静默成功）；默认不把浏览器全局带进 Node 测试。
  - 失败：记录 `textureAvifDirectFailures` 并回退占位/材质缺失（与现有加载失败语义一致，不崩溃页面）；无 VTC1 fallback（AVIF 条目不自带 VTC1）。
- 上传：复用 `createPixelsTextureData` / `VirtualMeshTextureLoader` 现有 RGBA8 贴图路径（`VirtualMeshPbrTextureFormat='avif'` 已存在），mip 由现有 Worker/主线程/GPU 生成；`pregen` 对 AVIF 条目显示 0 命中（不伪装内嵌 VTCM）。
- 新增统计（世界加载与流式）：`textureAvifDirectCount/Requests/Bytes/DecodeMs/Failures`、`textureAvifDirectBytes`、`textureAvifDirectDecodedWidth/Height`；`WorldDemo ?world=<vwp1>&...` 可观测；`VirtualMeshWorldDemo` 透传。
- 纹理类型/色彩：`sRGB` baseColor/emissive 与 `linear` normal/orm 保持现有材质绑定语义；normal 仍走 linear 采样，不与 ORM 默认变更耦合。

## 5. 测试、证据与量化计划

- **单测**（`packages/virtual-mesh/test/worldAvifDirectPhaseF.spec.ts`，预计 6–8 条）：
  1. 纯 AVIF 容器解析（宽高/品牌/profile，非法/截断拒绝）；
  2. `buildVwp1` AVIF 条目 layout/对齐/CRC/sha、minor=1；纯 VTC1 世界仍 minor=0 且 `world_demo.vwp1` 字节不变；
  3. `parseVwp1`/`parseVwp1Prefix` 暴露 AVIF 条目与摘要、错误拒绝（错 encoding/CRC/越界/混用 mipCache）；
  4. `loadVirtualWorldAsset` 注入 `decodeAvif` 命中 RGBA8 上传路径、统计正确、损坏回退不抛；
  5. `openVwp1StreamingWorld` AVIF 完整 Range 206 + 统计 + 失败回退/取消；不触碰 VTCM 缓存统计；
  6. 与 VTC1 路径同源世界 A/B：同一 1K AVIF 集分别以 VTC1(BC)+VTCM 与 AVIF 直存打包，验证材质/贴图绑定/尺寸/解码像素一致性（Node 侧用同一 `@jsquash/avif` 解码结果做参照）。
- **浏览器证据**（Chrome 159 headless，1440×840，本机 Vite dev server；最终 head 干净树重跑并报告 `meta.gitHead/workingTreeDirty/command/browser`）：
  - AVIF 直存世界（`world_avif_direct.vwp1`，4×1K PBR AVIF，不入库）`?world=...&avifDirect=1&texdec=main` **Phase 1 固定三用例**（去掉按实现保留/问号）：
    1. **静态整包**：`streaming=0&mip=auto`；
    2. **流式 Range**：`streaming=1&mip=auto`；
    3. **流式 Range + 强制 Worker mip**：`streaming=1&mip=worker`。
    - **`auto` 明确纳入 Phase 1**：原因——AVIF 直存条目没有内嵌 VTCM，`mip=auto` 必须走现有 RGBA8 自动 mip 路径（Worker 可用时 Worker，否则回退同步/主线程），并验证不会误命中 `pregen`；本设计不把 `mip=pregen` 纳入 Phase 1（AVIF 与 VTCM 互斥、无内嵌缓存，Phase 1 对 AVIF 条目请求 pregen 明确回退 auto 且 pregen 命中 0；是否新增 AVIF mip sidecar 或其它 mip 模式由 Phase 2 视实测决定）。
    - 三用例要求：0 console/page/validation error、贴图 4/4 解码成功、截图与 VTC1+VTCM 世界同相机画面一致（像素差异阈值/PNG sha 记录）；记录 `textureAvifDirect*` 统计；
  - 旧 VTC1 世界与 VTCM 回归保持（`world_demo.vwp1`、`worldPhaseF1060.spec.ts` 既有 6 条、streaming 回归）。
- **量化指标**（同素材 4×1K AVIF 335,284 B 基线，Phase 1 以实测修正）：wire/VWP1 大小对比（VTC1 3,670,272 B + VTCM 1,223,592 B + manifest/table ≈ 4.92 MB vs AVIF 直存 ≈ 0.36 MB，约 −92.7% wire）；GPU 显存对比按 [virtual-mesh-world.md](./virtual-mesh-world.md) 同一实测口径：**RGBA8 22,369,616 B vs BC 4,893,448 B（约 4.89 MB，22,369,616 / 4,893,448 ≈ 4.57× GPU）**，需如实记录；解码耗时（ImageDecoder vs createImageBitmap）、流式 Range 次数/字节、加载到首帧时间；不虚报性能收益，明确 tradeoff 与适用场景。
- **验收 AC**：① 旧包/旧 golden 逐字节不变；② AVIF 直存包解析/校验/打包往返单测通过；③ 浏览器 1K AVIF 世界无错误且画面与 VTC1 路径一致（或差异有量化解释）；④ 统计与量化报告齐全、证据绑定最终 head；⑤ CI 5/5 + Deploy PR build + preview 绿；⑥ 文档计数/口径与实测一致（无未核实数字）。

## 6. 风险、边界与预计

- **WebCodecs 兼容性**：`ImageDecoder` 在部分浏览器/版本不可用，回退 `createImageBitmap` 依赖浏览器内建 AVIF 解码；Node/CI 默认不解码 AVIF（注入或临时工具链），与现有 #1060 离线口径一致。
- **GPU 显存放大**：AVIF→RGBA8 使显存上升（按 world.md 同一实测口径：RGBA8 22,369,616 B vs BC 4,893,448 B（约 4.89 MB），约 **4.57×** BC），因此默认仍是 VTC1+VTCM；AVIF 直存适合 wire/首包敏感、显存预算足够或低分辨率贴图；后续可评估浏览器端转 BC（耗时/兼容风险另立）。
- **版本/兼容**：minor=1 会让旧 reader 拒绝含 AVIF 的包；需在文档/发布说明明确；纯 VTC1 包 minor=0 保持兼容。
- **范围控制**：不改 ORM 默认 RGB 触发（Cb-null 固定金属度为显式 opt-in，复用现有 ORM 编码/材质字段，见 §16.6）/不动 #1059 虚拟内存文件；`world-streaming.ts` 仅加贴图分支，注意与 #1059 后续合并冲突窗口。
- **预计**：格式/解析/工具/单测约 0.5 天；运行时静态+流式+注入解码与统计约 0.5 天；浏览器 3 用例/量化/证据/文档/CI 约 0.5 天；合计 **1–2 天**（视 CI 排队与浏览器 AVIF 解码验证一次通过情况）。实现与证据见 PR #1118。

## 6. Phase F-B 实现状态（2026-12-22，PR 待审核）

- **已实现**：
  - `tools/vgm-offline/avif-vwp1-meta.mjs`（AVIF 容器最小解析：ftyp 品牌/ispe 宽高/av1C/auxC）；`pack-vwp1.mjs` spec `format:'avif'`/`avif`/`file` 与 `--avif-direct`（AVIF 与 mipCache 互斥明确报错）；`vwp1-codec.mjs` 打包/校验（encoding=4、major.minor=1.1、manifest `textures[i].avif` 摘要必填且与二进制一致、AVIF ftyp/尺寸校验、minor 与 AVIF 存在性一致、纯 VTC1 世界 minor=0/旧字节不变）；`vwp1-format.ts` 解析/稀疏前缀校验（minor≤1、AVIF 摘要/互斥/品牌）；
  - 运行时：`format/avif-direct.ts`（`decodeAvifTexture` 缺省复用既有 `createImageBitmap` + Canvas2D → RGBA8，支持注入 `decodeAvif`；尺寸校验；失败 1×1 品红占位）；`virtual-world-loader.ts` 静态路径与 `world-streaming.ts` Range 路径 AVIF 分支（统计 `textureAvifDirectCount/Requests/Bytes/DecodeMs/Failures`、注入 `decodeAvif`、失败占位不抛错、rangePlan 含 AVIF 条目）；`textureDecodeSource='main'`，AVIF 解码耗时同时计入 `textureAvifDirectDecodeMs` 与 `textureMainThreadDecodeMs`（失败按墙钟计入后者；材质侧 `mainThreadBlockMs=0` 仅 VTC1 mip Worker 指标，不代表 AVIF 解码零耗时）；合成 `Vtc1DecodedTexture`（RAW_RGBA8）经 `decodedTextures` 回退复用 RGBA8 上传（`source=decoded`）；`VirtualMeshWorldDemo` 透传统计；
  - 单测：`packages/virtual-mesh/test/worldAvifDirectPhaseF.spec.ts` **8 条**（新增 C-4 解码统计/`textureDecodeSource` 断言与 C-5 manifest `avif` 摘要 width 篡改、minor 与 AVIF 条目存在性不一致负向拒绝；详见 [virtual-mesh-tests.md](./virtual-mesh-tests.md) §20）；浏览器 1K AVIF 直存世界（2 资产/4×1K）3 用例 `allZeroErrors=true`（静态/流式/auto，pregen 0 命中符合预期），世界 365,936 B、截图/非背景/哈希与量化见 PR 证据（pinned pr-screenshots）；同相机 VTC1+VTCM 参考 A/B 见下；
  - 量化：1K 4 贴图 AVIF 合计 335,284 B；AVIF 直存 VWP1 365,936 B（含 2 资产 24,325 B + manifest/表/对齐），VTC1+VTCM 参考贴图 4,893,864 B（VTC1 3,670,272 + VTCM 1,223,592）；GPU 显存 RGBA8 完整 mip 约 22,369,616 B vs BC 直传 4,893,448 B（约 4.57×，直存主要代价）；AVIF 解码 RGBA8 不计入 `gpuDirectChannels/gpuBytes`（压缩直传统计口径，后续可扩展）；**同相机 A/B**：VTC1+VTCM 参考截图（1440×840，462,653 B，sha256 `1a07e2f7…`，非背景 17.63%，平均亮度 22.53）vs AVIF 截图（452,343 B，sha256 `1a164bf9…`，非背景 17.62%，平均亮度 22.32）；逐像素 RGB 最大通道绝对差 mean 2.0049、p95 4、p99 126、max 162、PSNR 30.088 dB、>32/255 1.168%（验收阈值 mean≤4、p95≤8、PSNR≥28 dB、>32/255≤2% 均满足；差异来自浏览器 AVIF 解码 RGBA8 直存 vs 离线 BC 重编码与 VTCM mip 生成，非几何/相机/材质/光照差异）；
  - 与设计差异（如实）：运行时当前未使用 `ImageDecoder`，复用既有 `createImageBitmap` 路径（可作为后续优化）；`avif-set-to-vtc1 --copy-avif-to-world-spec` 未新增（本轮以 spec `format:'avif'`/--avif-direct 打包并在证据脚本手工生成 spec）；失败占位为 1×1 品红；
  - 范围：默认仍 VTC1+VTCM；旧 VTC1 世界字节不变；#212 ORM Cb-null 固定金属度已由 PR #1116 合并入 master（opt-in，默认仍 RGB ORM；本 PR 不修改 ORM 默认）；未 npm publish/未推 tag/不改许可。
