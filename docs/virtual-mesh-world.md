# 虚拟几何 PBR 贴图压缩（VTC1）与多资产世界包（VWP1）（M2 #1060 Phase B）

> 状态：**现行（Phase B 主体已落地；#1060 仍 OPEN）**。本文档定义 #1060 Phase B 新增的两类自研格式与运行时能力：
> 1. **VTC1（Virtual Texture Container v1）**：PBR 通道贴图容器（BC1/BC5/BC4x3/RAW，CPU 解码 + 可选 GPU BC1 直传）；
> 2. **VWP1（Virtual World Package v1）**：多资产世界包（多个 `.vgc` + `.vtc1` 贴图 + 材质/实例 + 确定性 manifest，
>    保留内嵌 VGC1 的分片/Range/页边界契约）；
> 3. **VMR3 元数据熵压缩（VGC1 v1.1，`metadataCodec = 3`）**：对 Phase A 的 VMT3 元数据做分块静态 rANS4 熵压缩
>    （格式细节见 [virtual-mesh-codec.md](./virtual-mesh-codec.md) §3.4 / §6.2）。
>
> 上游契约（不破坏）：VGC1 v1.0 语义、VGS1、`#1059` 流式 Range/页缓存、`loadVirtualMeshAsset` 自动嗅探、既有示例页；
> Phase B 是**最小高价值闭环**，后续优化与完整 PBR/阴影/多资产共享 arena 留 Phase C / #1059 Phase B / #1061。

---

## 1. 结论摘要

1. **PBR 贴图压缩（VTC1）**：4 通道（baseColor / normal / orm / emissive）小型确定性程序化 128×128 贴图：
   RGBA8 262,144 B → VTC1 **57,600 B（21.97%，4.55×）**；与无损 PNG 60,998 B 相比为 94.4%（且块布局更适合 GPU）。
   PSNR：baseColor 34.24 dB、normal 41.68 dB（平均法线角误差 1.11°）、orm 44.35 dB、emissive 35.17 dB；
   离线编码 128×128 四张合计约 45 ms、单张 CPU 解码 0.4–3.9 ms；上传口径：CPU 解码回退为 `rgba8unorm(-srgb)`（262,144 B），
   设备支持 `texture-compression-bc` 时 BC1 通道（baseColor/emissive）可直传 `bc1-rgba-unorm(-srgb)`，
   显存降至 147,456 B（为存储体积 2.56×）。
2. **多资产世界包（VWP1）**：单文件自包含 3 个 VGC1 资产（cube / two_components / small_16）+ 4 张 VTC1 贴图 + 1 材质 + 3 实例：
   **92,480 B（约 90.3 KiB）**（基准脚本短 manifest 口径 92,096 B，差异为 manifest 文案/对齐填充）；内嵌 `.vgc` 原始字节与独立编码逐字节一致，VGC1 内部 slice/页边界/CRC 不变；
   世界级 slice 绝对 Range 字节段 = `asset.offset + slice.byteOffset`，与 #1059 的引导前缀/按需 slice 契约兼容（测试覆盖）。
   示例页 `VirtualMeshWorldDemo` 加载世界包并以 3 个 runtime 共享同一 View 渲染多资产 triplanar PBR 虚拟几何，
   headless Chrome 验收脚本 20/20 通过、0 console/page/validation error。
3. **元数据熵压缩（VMR3，VGC1 v1.1）**：`citadel_1024` 元数据 VMT3 3,620,922 B → VMR3 **2,445,359 B（67.53%，−32.47%）**，
   总包 63,993,848 B（41.50%）→ **62,818,296 B（40.74%）**，省 1,175,552 B；相对 M1 `VGS1 + VMS1(gzip)` 62,099,119 B 的
   额外开销从 Phase A 的 +3.05%（+1,894,729 B）降到 **+1.16%（+719,177 B）**。
   运行时 parseVgc 对 `citadel_1024` VMT3 77.5 ms → VMR3 102.5 ms（+25 ms，约为整包 decode 5.6 s 的 0.4%），
   全页解码 1024 两口径逐页 **bit-exact 等价**（11,708/11,708）；编码器默认 `metadataCodec='auto'`（VMR3 更小才用，
   否则保留 VMT3；`metadataCodec:'vmt3'` 仍输出 Phase A v1.0 逐字节一致，sha256 `1841d6c9…`）。
4. **fuzz/边缘**：`node scripts/fuzz-virtual-mesh-codec.mjs`（确定性 seed，默认 300 次变异）覆盖 VGC1/VMR3/VTC1/VWP1
   离线解码/校验；运行时 TS 解码器在 `test/vmr3-edge.spec.ts` / `test/vtc1.spec.ts` / `test/vwp1.spec.ts` 中做确定性模糊；
   所有损坏/截断/非法输入均抛带格式前缀的可预期错误，不崩溃、不越界、不挂起（修复了离线 VGC1 校验器/ VMR3 解码器的
   损坏头巨量循环/分配边界）。
5. **量化/测试/交付**：基准数据 [1060b-assets-bench.json](./benchmarks/1060b-assets-bench.json) / `.csv` / `.svg`；
   新增测试 5 个文件 / 30+ 条（`vmr3-edge` / `vtc1` / `vwp1` / `pbr` / 既有 `vgc-codec` 扩展）；示例页与 headless 验收脚本
   `scripts/verify-virtual-mesh-world-demo.mjs`；AC 闭合状态见 §9（**Phase B 部分达成，未用 ✅ 掩盖未闭合项**）。

---

## 2. VTC1 纹理容器格式（v1.0）

通用约定：little-endian；4×4 块行主序（`by` 外层、`bx` 内层）；边缘块以边界像素钳制填充，解码按 `width/height` 裁剪；
`encoding` 定义如下：

| encoding | 名称 | 每 4×4 块字节 | 说明 / GPU 兼容 |
|---:|---|---:|---|
| 0 | `RAW_RGBA8` | 16 B×16（无块量化） | 原样 RGBA8（`width*height*4`）；用于极小/需要逐像素精确的贴图 |
| 1 | `BC1_RGB` | 8 B | 标准 BC1：`c0 u16 RGB565`、`c1 u16 RGB565`、16×2-bit 索引（`c0>c1` 4 色模式 / `c0<=c1` 3 色+透明）；可直传 `bc1-rgba-unorm(-srgb)`（需 `texture-compression-bc` feature），否则 CPU 解码 `rgba8unorm(-srgb)` |
| 2 | `BC5_RG` | 16 B | 2 个标准 BC4 块（R、G 各 8 B：`r0 u8`、`r1 u8`、16×3-bit 索引，`r0>r1` 8 值线性插值）；`semantic=1(normal)` 时解码按标准公式重建 Z 写入 B 通道（`nz = sqrt(max(0, 1 - nx² - ny²))`）；CPU 解码上传，块布局兼容 `bc5-rg-unorm`（直传留后续） |
| 3 | `BC4X3_RGB` | 24 B | 3 个标准 BC4 块（R/G/B 各 8 B）；用于 ORM 通道打包 `R=AO / G=roughness / B=metallic`；CPU 解码 `rgba8unorm` |

### 2.1 Header（64 B，offset 0）

`headerCrc32 = CRC-32/ISO-HDLC(Header[0..60))`。

| 偏移 | 大小 | 类型 | 字段 | 说明 |
|---:|---:|---|---|---|
| 0 | 4 | u32 | `magic` | `0x31435456`（ASCII `VTC1`） |
| 4 | 2 | u16 | `major` | `1`（不兼容变更递增；解码器仅接受 1） |
| 6 | 2 | u16 | `minor` | `0`（向后兼容新增；当前仅支持 0） |
| 8 | 4 | u32 | `width` | 1..4096 |
| 12 | 4 | u32 | `height` | 1..4096 |
| 16 | 1 | u8 | `encoding` | 0..3（上表） |
| 17 | 1 | u8 | `semantic` | 0=baseColor、1=normal、2=orm、3=emissive、4=other |
| 18 | 1 | u8 | `colorSpace` | 0=sRGB（`rgba8unorm-srgb`/`bc1-rgba-unorm-srgb`）、1=linear |
| 19 | 1 | u8 | `flags` | bit0 `hasAlpha`；其余位保留，未知位置 1 拒绝 |
| 20 | 2 | u16 | `blocksX` | `ceil(width/4)` |
| 22 | 2 | u16 | `blocksY` | `ceil(height/4)` |
| 24 | 4 | u32 | `payloadBytes` | 载荷字节（RAW=`width*height*4`，块格式=`blocksX*blocksY*块字节`） |
| 28 | 4 | u32 | `rawBytes` | 解码后 RGBA8 字节 = `width*height*4` |
| 32 | 4 | u32 | `payloadCrc32` | payload CRC32 |
| 36 | 4 | u32 | `rawCrc32` | canonical 解码 RGBA8 CRC32 |
| 40..60 | — | — | reserved | 写 0，解码器忽略 |
| 60 | 4 | u32 | `headerCrc32` | CRC32(Header[0..60)) |

Payload 紧随 Header（总长恰为 `64 + payloadBytes`，无尾随字节）；Header 不要求 64 B 对齐（单贴图体积小）。
`normal` + `BC5_RG` 的 canonical 解码：先解 R/G，再对每个像素 `B = round((nz*0.5+0.5)*255)`（`nx=R/255*2-1`、`ny=G/255*2-1`），
`A=255`；`rawCrc32` 按该 canonical 输出计算，离线与运行时解码必须逐字节一致（测试断言）。

### 2.2 错误处理

- 文件 < 64 B / magic 不符 / major ≠ 1 / minor > 0 / 头 CRC 不符 → 拒绝；
- 尺寸不在 1..4096、encoding/semantic/colorSpace 非法、flags 未知位、blocksX/Y 与尺寸不符、rawBytes ≠ w×h×4、
  payloadBytes 与 encoding 不符、文件长度 ≠ 64+payloadBytes、payload CRC 不符、raw CRC 不符 → 拒绝；
- 任意截断/尾随/字节翻转均抛带 `VTC1` 前缀的 `Error`，不崩溃/不越界/不产生未捕获非预期异常（fuzz 覆盖）。
- 运行时 API：`parseVtc1Header` / `decodeVtc1` / `uploadVtc1ToGpuTexture`（原始 GPUDevice 路径）/
  `createVtc1TextureData`（@feng3d/webgpu `Texture` 数据对象，供运行时 PBR 绑定）。

### 2.3 压缩率/质量（128×128 程序化 PBR，`docs/benchmarks/1060b-assets-bench.json`）

| 贴图 | encoding | RGBA8 B | VTC1 B | 占比 | 压缩比 | PNG B | vs PNG | PSNR | 法线角 | 编码 ms | 解码 ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseColor | BC1 (1) | 65,536 | 8,256 | 12.6% | 7.94× | 15,518 | 53.2% | 34.24 dB | — | 20.85 | 0.40 |
| normal | BC5 (2) | 65,536 | 16,448 | 25.1% | 3.98× | 18,947 | 86.8% | 41.68 dB | 1.11°（max?） | 14.16 | 3.22 |
| orm | BC4x3 (3) | 65,536 | 24,640 | 37.6% | 2.66× | 15,574 | 158.2% | 44.35 dB | — | 8.06 | 3.91 |
| emissive | BC1 (1) | 65,536 | 8,256 | 12.6% | 7.94× | 10,959 | 75.3% | 35.17 dB | — | 1.88 | 0.54 |
| **合计** | — | **262,144** | **57,600** | **21.97%** | **4.55×** | **60,998** | **94.4%** | — | — | **44.95** | **8.07** |

- 说明：ORM 三通道各用 BC4 8-bit 端点加密（比 BC1 颜色块更保精度），因此比 PNG 大（158%），换来独立通道精度与
  同步块解码；baseColor/emissive 是颜色图，BC1 明显小于 PNG 无损。
- 显存/上传口径：CPU 解码回退上传 `rgba8unorm(-srgb)`，4 张共 262,144 B（解码后 RGBA8，无 mip；mip 链留后续）；
  设备支持 `texture-compression-bc` 时 BC1 两张直传 `bc1-rgba-unorm(-srgb)`（16,512 B），normal/orm CPU 解码
  （131,072 B），合计 **147,456 B（存储体积 2.56×）**。直传路径避免 baseColor 的 CPU 解码；直传尚未在无 BC feature 的
  SwiftShader/无 GL 环境验证设备矩阵，留 #1063。
- 对照 VM `compress-textures.py` / WTX1 口径：VM 用 AVIF 4:4:4（BT.709 Cb-null 降 2 通道）压 1K/2K 真实素材，
  体积 −51.2%、PSNR 37.5–40 dB、法线 1.91°（见 [virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md) 与
  [virtual-mesh-codec.md](./virtual-mesh-codec.md) §5/M2 规划）；本批是**程序化 128×128 小型确定性贴图 + 自定义块容器**
  （无 AVIF 编解码外部依赖、可同步 CPU 解码、可 BC1 直传），两者素材/分辨率/编码器不同，**数值不可直接比较**，
  仅作管线能力与量级对照；真实 1K/2K PBR 素材/AVIF 互转仍留后续（见 §10）。

---

## 3. VWP1 世界包格式（v1.0）

单文件自包含（little-endian，各段 64 B 对齐，`fileBytes` 精确等于文件长度）：

```text
Header 256 B
Manifest JSON（确定性，无时间戳/无本机路径；`format='f3d-vwp1-manifest/1'`）
AssetTable（u16 assetCount 条目：资产 id + 绝对偏移/长度/CRC32/SHA-256 + VGC1 摘要）
TextureTable（u16 textureCount 条目：贴图 id + 绝对偏移/长度/CRC32/SHA-256 + VTC1 摘要）
MaterialTable（材质 id + baseColor/normal/orm/emissive 贴图索引(u16, 0xffff=none) + factor/标志）
InstanceTable（实例名 + assetIndex/materialIndex(u16, 0xffff=none) + translation/rotation/scale f32）
BlobRegion（assets .vgc + textures .vtc1，按顺序逐个 64 B 对齐；文件尾=最后一个 blob 末尾）
```

### 3.1 Header（256 B）

`headerCrc32 = CRC32(Header[0..248))`（248..252 为 CRC，252..256 保留）。

| 偏移 | 大小 | 字段 | 说明 |
|---:|---:|---|---|
| 0 | 4 | `magic` | `0x31505756`（ASCII `VWP1`） |
| 4/6 | 2/2 | `major`/`minor` | 1 / 0（major 不同拒绝；更高 minor 拒绝） |
| 8 | 4 | `flags` | 保留 0；未知位拒绝 |
| 12/16/20/24 | 4×4 | `assetCount`/`textureCount`/`materialCount`/`instanceCount` | 计数（索引 u16，上限 0xffff/0xfffe） |
| 28 | 8 | `manifestOffset` | 64 B 对齐，=256 |
| 36/40 | 4/4 | `manifestBytes`/`manifestCrc32` | manifest JSON 段 |
| 44/52/56 | 8/4/4 | `assetTableOffset`/`Bytes`/`Crc32` | 资产表 |
| 60/68/72 | 8/4/4 | `textureTableOffset`/`Bytes`/`Crc32` | 贴图表 |
| 76/84/88 | 8/4/4 | `materialTableOffset`/`Bytes`/`Crc32` | 材质表 |
| 92/100/104 | 8/4/4 | `instanceTableOffset`/`Bytes`/`Crc32` | 实例表 |
| 108 | 8 | `blobRegionOffset` | blob 区起点（64 B 对齐） |
| 116 | 8 | `blobRegionBytes` | = `fileBytes − blobRegionOffset` |
| 124/128 | 4/4 | `headerBytes`/`alignment` | 固定 256 / 64 |
| 132/140 | 8/8 | `totalAssetBytes`/`totalTextureBytes` | 内嵌资产/贴图字节合计 |
| 148 | 8 | `fileBytes` | 精确文件长度（截断/尾随拒绝） |
| 248 | 4 | `headerCrc32` | 覆盖 `[0,248)` |

### 3.2 表条目布局

- **Asset 条目**：`u16 idLen` → `id UTF-8` → `u64 offset` → `u32 length` → `u32 crc32` → `32 B sha256` →
  `u32 sourceTriangles` → `u32 totalPages` → `u32 rootPageCount` → `u32 sliceCount` → `u32 pagesPerSlice`（固定 68 B + id）。
- **Texture 条目**：`u16 idLen` → `id UTF-8` → `u64 offset` → `u32 length` → `u32 crc32` → `32 B sha256` →
  `u32 width` → `u32 height` → `u32 rawBytes` → `u32 payloadBytes` → `u8 encoding` → `u8 semantic` → `u8 colorSpace` → `u8 flags`
  （固定 68 B + id）。
- **Material 条目**：`u16 idLen` → `id UTF-8` → `4×u16 贴图索引（baseColor/normal/orm/emissive，0xffff=none）` →
  `4×f32 baseColorFactor` → `f32 metallicFactor` → `f32 roughnessFactor` → `f32 emissiveStrength` →
  `u32 flags`（bit0 doubleSided）（固定 40 B + id）。
- **Instance 条目**：`u16 nameLen` → `name UTF-8` → `u16 assetIndex` → `u16 materialIndex` →
  `3×f32 translation` → `4×f32 rotation(quaternion x,y,z,w)` → `3×f32 scale`（固定 44 B + name）。
- id 字符集 `[A-Za-z0-9_.-]+`、非空、表内唯一；UTF-8 严格解码；manifest 中 `assets/textures/materials/instances` 计数必须与表一致；
  JSON manifest 字段：`format/worldId/title/description/generator/pagesPerSlice/assets/textures/materials/instances/fallback/blobRegionOffset/fileBytes`。
- **校验**：`parseVwp1` 校验头/段 CRC、段对齐与顺序（manifest→各表→blob 不重叠）、表条目越界/重复 id/引用索引、
  内嵌资产 CRC + VGC1 magic、内嵌贴图 CRC + VTC1 magic；完整加载/校验再解码 VGC1 全页/VTC1 全量（`verify-vwp1.mjs` 默认）。
  任意截断/损坏/非法输入抛带 `VWP1` 前缀错误（运行时 `parseVwp1`）或 errors 列表（离线校验器）。

### 3.3 与 #1059 流式 / Range / 静态回退契约

- **内嵌 VGC1 字节不变**：每个 `.vgc` 按原始字节嵌入（VGC1 Header/码本/元数据/PageDir/SliceDir/PhysOrder/RootData/Slices
  及其内部相对偏移、CRC、`pagesPerSlice` 均不变）。因此页边界（逻辑 pageId/RootData）与 slice 边界（4 页/slice、64 B 对齐）
  与 #1059 完全一致；`asset.offset` 均 64 B 对齐。
- **Range 引导（#1059 Phase B 已实现于 `world-streaming.ts`）**：
  0. `openVwp1StreamingWorld({ url })`：`Range 0-255` → `parseVwp1Header` 得表段末尾 → `Range 256..tablesEnd-1` → `parseVwp1Prefix`；逐资产 `Range asset.offset..+255` + 引导前缀其余段 → `parseVgcStreaming`；slice/贴图世界绝对偏移 Range；单资产失败隔离/取消/回退；`rangePlan()` 给出世界前缀/资产引导/RootData/slice/贴图区间映射；
  1. 世界前缀（Header + Manifest + 4 张表，覆盖 `[0, blobRegionOffset)` 或到各表末尾）→ `parseVwp1Prefix(prefixBytes, fileBytes)`；
  2. 取某资产前 256 B（世界绝对 `asset.offset`）→ `getVwp1AssetBootstrapRange(parsed, assetId, header256)` 得到该资产引导前缀
     （Header+码本+元数据+PageDir/SliceDir/PhysOrder+RootData）的世界绝对字节段；
  3. 取回该引导前缀 → `resolveVwp1SliceRange(parsed, assetId, sliceIndex, bootstrapBytes)` 得到 slice 的世界绝对
     `worldByteOffset = asset.offset + slice.byteOffset` 与 `byteLength`；按 HTTP `Range: bytes=start-end` 取回 →
     `parseVgcStreaming`/`decodeVgcSliceRange` 独立解码（与单资产 `.vgc` 完全相同）。
  4. 根页解码：取 RootData 世界绝对段 `asset.offset + header.rootDataOffset .. +rootDataBytes` → `decodeVgcRootPage`。
- **缓存 key 建议**：世界资产 id + 内容 sha256（表内提供）+ sliceIndex / 绝对字节段；同一输入确定性输出可复现。
- **静态回退**：
  - 整包静态加载（`loadVirtualWorldAsset` 默认，即非 Range 路径）；服务端不支持 Range 时可直接整包取回后按上述 API 或
    运行时整包加载；世界包缺失/损坏时 `loadVirtualWorldWithFallback(url, { fallbackAssetUrl })` 回退单资产 `.vgc/.vgm`
    （示例页默认回退 `citadel_128.vgm`，`?fallback=` 可覆盖/置空）；
  - 传统网格/无 WebGPU 回退沿用既有示例/释放文档口径（`?no-webgpu=1` 明确提示）。

---

## 4. 元数据熵压缩 VMR3（VGC1 v1.1，`metadataCodec = 3`）

- **版本策略**：VGC1 `minorVersion=1` 新增 `metadataCodec=3`（VMR3：VMT3 payload 分块静态 rANS4 熵压缩）；
  `minorVersion=0` 文件（Phase A）仍完全支持；旧 v1.0 解码器按既有规则拒绝更高 minor；
  `metadataCodec=3` 要求 `minorVersion>=1`（不一致拒绝）；`metadataCodec=1/2` 在 v1.1 中仍可表示（编码器 `auto` 在
  VMR3 不更小时回退 VMT3 codec=1 并写 minor=0，保证不膨胀且 v1.0 兼容）。
- **容器 VMR3**（见 `tools/vgm-offline/vmr3-codec.mjs` / `packages/virtual-mesh/src/format/vmr3-decoder.ts`）：
  Header 32 B（`magic 'VMR3'` / version=1 / headerBytes=32 / `rawBytes` / `rawCrc32` / `blockSize`（默认 16384）/
  `blockCount` / `storedBytes` / `headerCrc32`），后接每块：`u32 rawLen`、`u32 storedLen`、`u16 symCount`、
  `symCount × (u8 symbol, uvarint freq 1..2048)`、`4×u32 rANS4 state`、payload；每块静态频次表归一化到 `M=2048`
  + 4 路交错 rANS4（同 VGS1 约定），解码校验 magic/头 CRC/块头/频次和/终态/载荷长度/尾随/原始 CRC/压缩比上限。
- **为何是块级 Order-0**：VMT3 各列（c8/c8r/cone/varint 等）分布差异大，16 KB 块级静态模型让局部列分布自适应，
  同时保持完全自包含（无需外部字典/训练码本）；实测 citadel_1024 2,445,359 B（与 deflate 参考 2,393,238 B 相差约 2.2%，
  在无 zlib/DecompressionStream 同步依赖的前提下取得接近 deflate 的效果）。
- **量化收益**（VGC1 v1.0 VMT3 → v1.1 VMR3，同输入/同 pagesPerSlice=4）：
  - `citadel_128`：元数据 56,295 → 45,758 B（−18.72%），总包 1,265,377 → 1,254,817 B（51.22% → 50.80% of `.vgm`）；
  - `citadel_512`：元数据 904,190 → 625,689 B（−30.80%），总包 17,424,675 → 17,146,211 B（45.10% → 44.38%）；
  - `citadel_1024`：元数据 3,620,922 → 2,445,359 B（−32.47%，省 1,175,563 B），总包 63,993,848 → 62,818,296 B
    （41.50% → 40.74%，省 1,175,552 B；相对 M1 `VGS1+VMS1(gzip)` 62,099,119 B 的偏差从 +3.05% 改善到 **+1.16%**）。
- **解码开销**：parseVgc（含 VMR3 解压）citadel_1024 77.5 → 102.5 ms（+25.0 ms，噪声下 3 次中位；共享主机波动见 §6）；
  全包解码 VMT3 5,805 ms vs VMR3 5,601 ms（含页解码约 5.6 s，VMR3 开销占比 <0.5%，两口径逐页 bit-exact 11,708/11,708）。
  优化方向（Phase C）：VMR3 解压逐块复用 LUT / scratch；免重组直解（需对齐 VMZ8 posBits 缩放口径）。

---

## 5. 运行时 API 与示例

### 5.1 导出（`@feng3d/virtual-mesh`）

- 贴图：`parseVtc1Header`、`decodeVtc1`、`verifyVtc1Structure`（离线）、`uploadVtc1ToGpuTexture`（原始 GPUDevice）、
  `createVtc1TextureData`（@feng3d/webgpu `Texture` 数据对象）；类型 `Vtc1Header` / `Vtc1DecodedTexture`。
- 世界包：`parseVwp1`、`parseVwp1Prefix`、`getVwp1AssetBootstrapRange`、`resolveVwp1SliceRange`、
  `resolveVwp1SliceRangeFromParsed`、`loadVirtualWorldAsset`、`loadVirtualWorldWithFallback`、`createWorldAssetFetcher`、
  `transformLoadedVirtualMeshAsset`、`buildWorldAssetUrl`、`parseWorldAssetId`；类型 `Vwp1Parsed` / `Vwp1AssetEntry` /
  `Vwp1TextureEntry` / `Vwp1Material` / `Vwp1Instance` / `LoadedVirtualWorld` / `VirtualWorldLoadStats`。
- 运行时扩展：`createVirtualMeshRuntime({ pbrMaterial?, preloaded?, shadeOverlay? })`（原有参数/行为不变；`pbrMaterial`
  启用 triplanar PBR 着色，`preloaded` 跳过 fetch/parse/decode，`shadeOverlay` 支持同 View 多 runtime 叠加）；
  同一 View 现可注册多个 runtime（`VirtualMeshCull`/`VirtualMeshShade` 贡献者按注册顺序拼接，`dispose()` 可移除）。
- 元数据：`decodeVmr3`（`src/format/vmr3-decoder.ts`）、VGC1 解析自动支持 `metadataCodec=1/2/3`。

```ts
import {
    loadVirtualWorldAsset, loadVirtualWorldWithFallback, createWorldAssetFetcher,
    createVtc1TextureData, transformLoadedVirtualMeshAsset, createVirtualMeshRuntime,
    createVirtualMeshScene, parseVwp1Prefix, getVwp1AssetBootstrapRange, resolveVwp1SliceRange,
} from '@feng3d/virtual-mesh';

// 1) 静态整包加载世界（资产 VGC1 + 贴图 VTC1）
const world = await loadVirtualWorldAsset('/virtual-mesh/world/world_demo.vwp1');
// 2) 世界包不可用时回退单资产
const res = await loadVirtualWorldWithFallback(url, { fallbackAssetUrl: '/virtual-mesh/citadel_128.vgm' });
// 3) PBR 贴图数据对象 + 多实例 runtime（预加载变换后的虚拟几何）
const pbr = {
    textures: {
        baseColor: createVtc1TextureData(world.textures.get('pbr_baseColor')),
        normal: createVtc1TextureData(world.textures.get('pbr_normal')),
        orm: createVtc1TextureData(world.textures.get('pbr_orm')),
        emissive: createVtc1TextureData(world.textures.get('pbr_emissive')),
    },
};
// 4) Range 规划（#1059）
const sparse = parseVwp1Prefix(worldPrefixBytes, fileBytes);
const boot = getVwp1AssetBootstrapRange(sparse, 'small_16', header256Bytes);
const range = resolveVwp1SliceRange(sparse, 'small_16', 0, bootstrapBytes); // 绝对 worldByteOffset/byteLength
```

### 5.2 离线脚本

```sh
# 程序化 PBR 贴图 → VTC1（4 通道 + manifest/PSNR/角误差）
node tools/vgm-offline/pack-textures.mjs --out tools/vgm-offline/out/pbr --prefix pbr --size 128 --verify
# 生成示例世界（3 个 VGC1 夹具 + 4 张 VTC1 → VWP1 + manifest/build JSON；确定性）
node tools/vgm-offline/make-world-demo.mjs
# 从 spec 打包任意世界（assets: vgm/vgc，textures: vtc1，materials/instances）
node tools/vgm-offline/pack-vwp1.mjs --spec <world.spec.json> --out <world.vwp1> --verify
# 独立校验世界包（结构/CRC/manifest/内嵌 VGC1 回环/VTC1 解码）
node tools/vgm-offline/verify-vwp1.mjs <world.vwp1>
# 元数据压缩基准（VGC1 v1.0 vs v1.1；详细命令见 §6）
```

### 5.3 示例页 `VirtualMeshWorldDemo`

- 文件：`packages/feng3d/examples/src/renderer/VirtualMeshWorldDemo.html` + `.ts`；默认加载
  `../../virtual-mesh/world/world_demo.vwp1`（随仓库跟踪的 90 KiB 小型确定性世界包，位于
  `packages/feng3d/examples/resources/virtual-mesh/world/`，由 `make-world-demo.mjs` 生成）；
- 渲染：每个世界实例创建一个 `VirtualMeshRuntime`（共享同一 View，后续实例 `shadeOverlay` 保留前序颜色；每个实例 CPU 侧
  平移+均匀缩放其几何/簇球/CPU 参考/基线，保持 cull/着色/CPU 校验一致），triplanar PBR 着色采样 4 张 VTC1 贴图
  （不依赖资产 UV；VMZ8 UV 位保持解码兼容但本批未使用）；世界有 3 个实例同时渲染（small_16 居中、cube 左、two_components 右）；
- UI：HUD（世界包分项/加载分项/源三角形/页/簇/贴图体积与解码比率/实例行/诊断 0 error）、右上 VTC1 4 通道解码预览、
  视角按钮（默认/近景/远景）、自动旋转、鼠标拖拽旋转/滚轮缩放；
- URL：`?world=<url>`、`?fallback=<单资产>`（默认 `citadel_128.vgm`，传空禁用）、`?no-webgpu=1`；
  **#1059 Phase B 流式模式**：`?streaming=1`（VWP1 多资产并发 Range 流式，每实例 `streamingAsset + instanceTransform` 装配流式 runtime）、`?budget=8`、`?workers=`、`?feedbackInterval=2`、`?feedbackThrottle=adaptive`；单资产打开失败隔离跳过该实例继续渲染其余资产；流式不可用/失败回退整包静态 VWP1 或 `fallback` 单资产；
  **#1061 Phase B 画质开关（静态/流式共用）**：`?shadows=0` 关闭阴影（默认开）、`?tricull=1` 开启逐三角形剔除（默认关）；静态与 `?streaming=1` 分支共用 `WORLD_SCENE_OPTIONS`（`shadows/postProcess/triangleCulling` 等），`?streaming=1&shadows=1&tricull=1` 下三个 runtime 的 PBR/阴影/逐三角形剔除均实际生效（GPU 统计与画面对照见 `scripts/verify-virtual-mesh-streaming-phaseb.mjs` 场景 A2）。**边界**：流式模式下 `runtime.verifyTriangleCulling()` 的 CPU 参考依赖静态路径维护的 CPU 侧 arena 镜像，流式验收以 `getRuntimeStates()` 的 GPU 统计（`shadow.enabled`、`triCull.inputTriangles/visibleTriangles/drawArgs`）与画面差异为准（CPU 镜像/逐记录校验留 Phase C）；
- 调试 API：`window.__vmWorld`（`isReady/isFallback/getSnapshot/setView/setAutoRotate/setHudVisible/requestRender`，Phase B 新增 `getRuntimeStates()/getStreamingSnapshot()/waitStreamingConverged()`）；`getSnapshot()` 的 `shadows/triangleCulling/scenes` 反映实际写入场景的参数（`requested` 为 URL 请求值），`getRuntimeStates()` 回读每个 runtime 的 GPU 阴影/逐三角形剔除/PBR 状态；
- 验收：`node scripts/verify-virtual-mesh-world-demo.mjs --out tmp/vm-world-evidence`（Node 22 + Playwright headless Chrome：
  默认世界 20/20 检查、默认/近景截图、单资产回退、`?no-webgpu=1`、0 console/page/validation/requestFailed error）；
  流式+画质组合由 `node scripts/verify-virtual-mesh-streaming-phaseb.mjs --out tmp/vm-streaming-phaseb` 场景 A2 覆盖
  （`?streaming=1&shadows=1&tricull=1` 收敛 `[true,true,true]`、场景参数应用、3 runtime `shadow.enabled=true/mapSize=1024`、
  `triCull` 输入/可见三角形与 `drawArgs=[3,visible,0,0]`、阴影开/关画面强差异、与静态同参数对照、0 error；
  另有 `?streaming=1&shadows=0&tricull=0` 关闭对照）；
  截图证据记录见下方与 PR（不入库；`pr-screenshots/1060b/`，合并后公开预览 URL：
  `https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html`）。
- 说明：新示例页**未加入** `e2e/virtualMesh.config.ts` 黄金基线（golden 基线变更与 e2e 视觉基线归 #1063）；
  既有 `VirtualMeshDemo`/`VirtualMeshMetricsDemo`/`VirtualMeshStreamingDemo` 行为/配置未改，不破坏现有 demo。

---

## 6. 量化结果（Node 22 / CPU，2026-12-17；完整见 `docs/benchmarks/1060b-assets-bench.{json,csv,svg}`）

**环境**：Windows 10 19045 · Intel Core i7-10700F（8c16t）· 48 GB RAM · Node v22.24.0。
**口径**：Node/CPU（无浏览器/GPU）；实时基准由 `scripts/bench-virtual-mesh-assets.mjs` 采集：VGC1 编码每资产 `vmt3`/`vmr3` 各一次；
运行时 `parseVgc`/`decodeAllVgcPages` 在独立 vitest 进程 warmup 1 + 3 次中位；世界包 `loadVirtualWorldAsset` warmup 1 + 3 次中位；
贴图为离线 JS 编码/解码。共享主机负载会放大绝对耗时（Phase A 同机 1024 解码 5.4 s，本次 5.6–5.8 s；parse 1024 VMT3 77.5 ms
高于 Phase A 92.9 ms 是不同运行/负载下的波动，**VMT3/VMR3 的相对差更可靠**）：

| 资产 | 输入 `.vgm` B | VMT3 总包 B | VMR3 总包 B | 总包占 `.vgm` | 元数据 VMT3 B | 元数据 VMR3 B | 元数据节省 | VMT3 parse ms | VMR3 parse ms | VMT3 decode ms | VMR3 decode ms | 逐页 bit-exact |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| citadel_128 | 2,470,327 | 1,265,377 | 1,254,817 | 50.80%（原 51.22%） | 56,295 | 45,758 | −18.72% | 3.74 | 4.96 | 120.03 | 145.15 | 200/200 |
| citadel_512 | 38,639,096 | 17,424,675 | 17,146,211 | 44.38%（原 45.10%） | 904,190 | 625,689 | −30.80% | 47.33 | 35.51 | 2,053.15 | 2,056.88 | 2,978/2,978 |
| citadel_1024 | 154,191,370 | 63,993,848 | 62,818,296 | **40.74%**（原 41.50%） | 3,620,922 | 2,445,359 | **−32.47%** | 77.53 | 102.52 | 5,805.25 | 5,601.16 | 11,708/11,708 |

- `citadel_1024` 分项（VMR3）：Header 256 + 码本 27,414 + 元数据 2,445,359 + PageDir 374,656 + SliceDir 93,664 +
  PhysOrder 46,828 + RootData 14,893 + slice 头 93,664 + 页记录 59,628,731 + 对齐填充 92,831 = 62,818,296 B；
  页记录（VGS1）与 Phase A 完全一致（59,628,731 B），收益全部来自元数据熵压缩；VMT3/VMR3 编码耗时本次 7,275 / 7,141 ms
  （Phase A 记录 5,007 ms，负载差异；VMR3 新增编码工作为 3.62 MB 分块 rANS4，35 ms 量级，包含在 metadata 阶段）。
- 相对 M1 `VGS1+VMS1(gzip)` 62,099,119 B（40.3%）：VMR3 62,818,296 B 仍多 719,177 B（**+1.16%**，vs Phase A +3.05%），
  换来单文件自包含/分片/CRC/随机访问/免 gzip 同步解压；剩余差值主要是索引/目录/对齐（0.74 MB）。
- **贴图/世界包**：见 §2.3 与 §3.3；VWP1 基准世界 92,096 B（仓库示例页资源 `world_demo.vwp1` 为 92,480 B，含更长 manifest 文案；两者均为 3 个 `.vgc` 28,933 B + 4 张 VTC1 57,600 B + 表/manifest 约 5.3 KB +
  对齐约 0.2 KB），打包 14.47 ms，离线校验（含全量 VGC1 回环 + VTC1 解码）6.93 ms，运行时 `loadVirtualWorldAsset`（3 资产解码/解包/
  基线 + 4 贴图解码）中位 **7.37 ms**（parse 0.49 / assets 4.71 / textures 1.96 ms），贴图解码 4 张 2.34 ms，
  贴图解码内存 4×128×128×4 = 262,144 B；示例页默认加载（fetch+parse+3 runtime GPU setup+首帧）在 headless Chrome 中
  从 goto 到 `isReady` < 2 s（截图见 PR）。

### 6.1 复现命令

```sh
# 0) 依赖与测试（Node 22）
npm ci --ignore-scripts --registry=https://registry.npmmirror.com --replace-registry-host=always
# 1) 离线端到端（小资产在仓库内）
node tools/vgm-offline/pack-textures.mjs --out tools/vgm-offline/out/pbr --prefix pbr --size 128 --verify
node tools/vgm-offline/make-world-demo.mjs
node tools/vgm-offline/verify-vwp1.mjs packages/feng3d/examples/resources/virtual-mesh/world/world_demo.vwp1
node tools/vgm-offline/pack-vgc1.mjs --vgm packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm \
  --id citadel_128 --out tools/vgm-offline/out/citadel_128.vgc --verify
node tools/vgm-offline/verify-vgc.mjs tools/vgm-offline/out/citadel_128.vgc \
  --vgm packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm --decode
# 2) 测试 / fuzz / 示例页 headless 验收
npx vitest run packages/virtual-mesh
node scripts/fuzz-virtual-mesh-codec.mjs --iterations 300 --seed 1060 --json tmp/fuzz-report.json
node scripts/verify-virtual-mesh-world-demo.mjs --out tmp/vm-world-evidence
# 3) 基准（大资产不入库：放到 tools/vgm-offline/out/ 或临时目录再传参）
node scripts/bench-virtual-mesh-assets.mjs \
  --citadel-128 packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm \
  --citadel-512 tools/vgm-offline/out/citadel_512.vgm \
  --citadel-1024 tools/vgm-offline/out/citadel_1024.vgm \
  --out docs/benchmarks/1060b-assets-bench.json --iterations 3
```

---

## 7. 测试与 fuzz 覆盖

| 测试文件 | 覆盖 |
|---|---|
| `packages/virtual-mesh/test/vgc-codec.spec.ts`（扩展） | Phase A 13 项保留 + Phase B 兼容（`metadataCodec:'vmt3'` 输出 v1.0 逐字节 sha 一致）、VMR3 与 VMT3 解码 bit-exact 等价、VMR3 元数据损坏/截断/版本不一致/尾随拒绝（16 项通过） |
| `packages/virtual-mesh/test/vmr3-edge.spec.ts` | VMR3 多尺寸/块边界往返（离线/运行时一致/确定性）、容器损坏/截断/非法块/重复符号/尾随、VGC1/VMR3/VTC1/VWP1 确定性模糊（160 次变异/截断/头 CRC 重算，全部可预期错误） |
| `packages/virtual-mesh/test/vtc1.spec.ts` | 4 种 encoding × 5 种尺寸（含 1×1/3×5/17×33 非 4 倍数边缘）往返与离线/运行时逐字节一致、normal Z 重建/ORM/BC1 端点、确定性、示例资源解码、损坏/截断/非法头、确定性模糊（120 次） |
| `packages/virtual-mesh/test/vwp1.spec.ts` | 示例世界解析/manifest/资产/贴图/材质/实例、内嵌 VGC1 与独立编码逐字节一致、`loadVirtualWorldAsset` 统计/mismatchCount=0、Range（`parseVwp1Prefix`/bootstrap/slice 绝对段独立解码与整包 bit-exact）、静态回退（单资产 + 无回退抛错 + 回退失败组合错误）、损坏/截断/头/表/manifest/内嵌块拒绝 |
| `packages/virtual-mesh/test/pbr.spec.ts` | PBR TSL 生成 WGSL（5 storage / 4 采样器绑定 / 反射 + pipeline layout）、`createVtc1TextureData` 数据对象、`uploadVtc1ToGpuTexture`（BC1 直传/CPU 回退/sRGB/linear/BC5/BC4x3/RAW/256B 行对齐/dispose） |
| `packages/virtual-mesh/test/assets-bench.spec.ts` | 环境变量触发的 Phase B 运行时基准采集（默认 skip，不进入 CI 常规） |
| `scripts/fuzz-virtual-mesh-codec.mjs` | 离线解码/校验入口确定性 fuzz（VGC1/VMR3/VTC1/VWP1；300 次，seed 1060，accepted 1 / rejected 299 / failures 0） |
| `scripts/verify-virtual-mesh-world-demo.mjs` | 示例页 headless 验收 20 项（默认世界/PBR 帧/截图非背景像素/视角切换/单资产回退/?no-webgpu=1/0 error） |

边界加固（fuzz 暴露）：离线 `verifyVgc1Structure` 对损坏头计数/偏移未做早退导致巨量循环/DataView 越界 → 已加计数上限、
头 CRC/fileBytes/段 CRC/页边界早退与 slice/root 读越界守卫；VMR3 解码增加 `rawBytes` 合理性上限（≤128 MiB 且 ≤
`max(1 MiB, (stored−32)×64)`）与 `blockCount` 上限防压缩炸弹/伪造头大分配；VWP1 校验段越界/计数检查早退防 CRC 巨量循环。

---

## 8. 与 VM 原型（WTX1/WMT1/compress-textures.py）对照及口径差异

| 项 | VM 原型 | 本批（feng3d Phase B） | 口径/差异 |
|---|---|---|---|
| 贴图容器/压缩 | `compress-textures.py`：AVIF 4:4:4（BT.709 Cb-null 2 通道）+ `WTX1` 打包（url→mime→bytes 简单索引） | 自研 `VTC1`：BC1/BC5/BC4x3/RAW 块量化 + 通道打包 + semantic/colorSpace/flags + CRC | VM 依赖外部 `avifenc`/PIL，偏离线网站资产；VTC1 无外部依赖、同步 CPU 解码、可 BC1 直传 GPU；素材为 128×128 程序化而非 1K/2K 真实照片，**压缩率/PSNR 不能直接横比**（VM 42.92→20.95 MB、−51.2%、37.5–40 dB、法线 1.91° 为真实世界 AVIF 结果；本批 262,144→57,600 B、21.97%、PSNR 34–44 dB、法线 1.11°） |
| 多资产世界包 | `WMT1`：`magic+assetCount` + 每资产 id + 整段 `VMS1`（元数据/码本/索引，gzip 后 `.wmeta.gz`），资产数据在独立 `.vgs` 文件；贴图在独立 `.wtex`（`WTX1`） | 自研 `VWP1`：单文件内嵌完整 `.vgc` 字节 + `.vtc1` 贴图 + manifest JSON + 资产/贴图/材质/实例表 + 绝对偏移/CRC/SHA-256；64 B 对齐，slice 绝对 Range 兼容 #1059 | WMT1 是「元数据捆绑 + 外部载荷文件」，依赖 `.gz`/外部 URL；VWP1 自包含单文件且保留 VGC1 slice 契约（可 Range 按需取 slice）；材质/实例/确定性 manifest 更完整；未做 VM 格式互转（§10） |
| 元数据 | `VMT3` 列式量化（gzip 在 `.vmt3.gz` 外层）/ WMT1 外层 gzip | VGC1 内 `metadataCodec=3 VMR3`：VMT3 payload 分块 rANS4 熵压缩（无 gzip 依赖、同步解码） | 压缩率 citadel_1024 元数据 3.62 MB → 2.45 MB（67.5%），接近 deflate 参考 2.39 MB（约 +2.2%）；VM 侧 gzip 由浏览器/Node 解压；格式版本 VGC1 v1.1 记录兼容策略 |
| 流式/页边界 | 4 页/VMS1 slice + Range | VGC1 4 页/slice + 64 B 对齐 + VSL1 自描述；VWP1 世界绝对偏移 = asset.offset + slice.byteOffset；稀疏前缀解析/引导 Range/独立 slice 解码 API 与测试；#1059 Phase B `openVwp1StreamingWorld` 多资产并发 Range 流式 + 共享 4 KB 池逻辑层（153 页 vs 固定 129 @8MB） | 与 #1059 契约一致；跨 runtime 统一 GPU 4 KB 缓冲区装配/共享 decode pool 仍留 #1059 Phase C（本批每资产/每实例独立 GPU arena + 逻辑共享池/多实例引用计数） |
| 运行时/示例 | VM demo 5 个世界，真实 PBR 贴图 + 多资产场景 | `VirtualMeshWorldDemo`（3 资产同屏、triplanar PBR 4 通道、VTC1 预览、回退提示、调试 API）；多 runtime 共享 View | VM 在线 demo 含阴影/GTAO/后处理/真实世界素材；本批只做最小带纹理 PBR 虚拟几何（简化金属度-粗糙度光照，triplanar 而非 UV，无阴影/后处理/完整延迟材质解析）→ #1061 |

---

## 9. 验收标准（#1060 Phase B 部分）闭合状态

| AC / Phase B 要求 | 交付与证据 | 状态 |
|---|---|---|
| 贴图压缩 + PBR 资产管线（通道/离线打包/压缩率/解码上传开销/GPU 兼容/文档与 VM 对照） | VTC1 格式 + `tools/vgm-offline/{vtc1.mjs,pack-textures.mjs,pbr-procedural.mjs}` + 运行时 `format/vtc1.ts` / `GPU/texture-upload.ts` / `logic/VirtualMeshPbr.ts` + 测试（`vtc1.spec.ts` / `pbr.spec.ts`）；4 通道 128×128：262,144→57,600 B（21.97%，4.55×），PSNR 34.24/41.68/44.35/35.17 dB，法线角 1.11°；§2.3/§8 | ✅（程序化小型素材；真实 1K/2K/AVIF 互转与直传 BC5/BC4 留 Phase C） |
| 多资产/世界包（格式 + 离线 packer/verify + 运行时加载 + 流式/Range 兼容 + 静态回退 + 示例） | VWP1 规格 §3；`tools/vgm-offline/{vwp1-codec.mjs,pack-vwp1.mjs,verify-vwp1.mjs,make-world-demo.mjs}`；运行时 `world/{vwp1-format.ts,virtual-world-loader.ts}`；`vwp1.spec.ts`（解析/加载/Range/回退/损坏）；`VirtualMeshWorldDemo.{html,ts}` + `verify-virtual-mesh-world-demo.mjs` 20/20 + 截图；示例世界 92,480 B（基准口径 92,096 B）；**#1059 Phase B**：`streaming/world-streaming.ts`（世界绝对偏移 Range 并发流式）、`VirtualMeshWorldDemo ?streaming=1`、`verify-virtual-mesh-streaming-phaseb.mjs` 40/40 历史 + 新增流式画质开关 A2 场景后本地 35/35（无 10M+ 资产；含 10M+ 52/52）（世界流式 13×206/Range 映射/错误隔离/回退 + 10M+ 实测）；共享 4 KB 池逻辑层量化（8 MB 153 页 vs 固定 129，同页省 15.24%） | ✅（Phase B 多资产并发 Range 流式/共享池逻辑层/错误隔离已交付；跨 runtime 统一 GPU 4 KB 缓冲区装配/32MB churn 抑制/ring 自适应留 #1059 Phase C） |
| 元数据熵压缩/优化（收益量化、随机访问/分片/位精确、与 Phase A 兼容/版本策略） | VGC1 v1.1 `metadataCodec=3 VMR3`（`tools/vgm-offline/vmr3-codec.mjs` + `format/vmr3-decoder.ts`）；`vgc-codec.spec.ts` 兼容/损坏测试；`vmr3-edge.spec.ts`；citadel_1024 元数据 −32.47%、总包 41.50%→40.74%、相对 M1 偏差 +3.05%→+1.16%、逐页 bit-exact 11,708/11,708；v1.0 输出 sha 保持不变 | ✅（免重组直解/scratch 复用/跨块 LUT 留 Phase C） |
| fuzz/边缘（编码/解码/纹理/多资产损坏、截断、非法输入、极端尺寸） | `scripts/fuzz-virtual-mesh-codec.mjs`（300 次确定性，0 failure）+ 运行时 `vmr3-edge.spec.ts`（160 次）/ `vtc1.spec.ts`（120 次）+ 各损坏/截断/非法头/极端尺寸/空数据用例；fuzz 暴露的离线校验器/解码器边界已修 | ✅（10M+ 大资产 CI 端到端编码/跨平台矩阵留 #1063 / #1065） |
| 量化/测试/证据/交付（基准/AC 表/干净 clone/链接核对/风险→后续/Draft PR） | `docs/benchmarks/1060b-assets-bench.{json,csv,svg}` + `scripts/bench-virtual-mesh-assets.mjs`；测试/覆盖率/门禁/CI（见 PR 正文与本报告）；Draft PR `Refs #1060`；截图/证据 `pr-screenshots/1060b/` | ✅（PR/CI 状态以最终回报为准） |
| 真实 1K/2K PBR 素材/AVIF/WTX1 互转、GPU BC5/BC4 直传、多资产单场景共享页池/arena、完整 PBR 材质/阴影/后处理/UV 采样 | 未在本批 | ⏳ 留 #1060 Phase C / #1059 Phase B / #1061 |

**关闭口径**：#1060 仍 **OPEN**；本批为 Phase B 主体（最小高价值闭环），上述 ⏳ 项与完整 PBR/流式多资产留后续；条目 #123 合并后关闭。

---

## 10. 已知限制、风险与 Phase C 建议

1. **贴图**：程序化 128×128 非真实 PBR 素材；AVIF/WTX1 互转与真实 1K/2K 素材压缩率待 Phase C（需素材来源/许可/托管决策）；
   BC5/BC4x3 直传 GPU（`bc5-rg-unorm`/自定义 BC4x3 → 需 shader/格式转换）与 mip 链/各向异性采样未做；
   BC1 直传仅在设备 `texture-compression-bc` 时可用，SwiftShader 等无 feature 环境走 CPU 解码（已在文档注明，未做矩阵验证）。
2. **PBR 渲染**：triplanar 采样不依赖 UV（VMZ8 UV 位仍跳过/未写入顶点流），光照是简化金属度-粗糙度（无阴影/GTAO/IBL/后处理/
   延迟材质解析）；与 #1061 完整 PBR/阴影统一衔接。
3. **多资产**：示例用「每个实例一个 runtime + 独立 GPU 页池 + 独立深度附件」；同屏实例不相交时正确（靠 `shadeOverlay` 保留颜色），
   重叠时后渲染实例覆盖前实例（无跨 runtime 深度合并），跨资产共享 arena/统一页池/单场景实例矩阵/GPU 页池 LRU 留 #1059 Phase B；
   实例变换的旋转/非均匀缩放未支持（仅平移+均匀缩放）；多实例同资产多次加载（演示世界每资产 1 实例）。
4. **世界包流式**（#1059 Phase B 更新）：已提供 `openVwp1StreamingWorld` 多资产并发 Range 流式（世界前缀/资产引导/RootData/slice/贴图世界绝对偏移 206、并发调度/取消/错误隔离/回退、`rangePlan`/`rangeLog`/`stats`）与 `VirtualMeshWorldDemo ?streaming=1`（3 资产/4 贴图/3 实例全部流式，浏览器验收 A2 场景后本地 35/35、含 10M+ 52/52 检查 PASS；10M+ `citadel_1024` 96 MB 收敛/32 MB 压力如实不收敛，见 [streaming.md](./virtual-mesh-streaming.md) §8）；流式与静态共用 `WORLD_SCENE_OPTIONS`，`?streaming=1&shadows=1&tricull=1` 下阴影/逐三角形剔除/PBR 均生效（`getRuntimeStates()` GPU 统计；流式 `verifyTriangleCulling()` CPU 参考边界见 §5.3）；**限制**：GPU 侧仍每实例独立 runtime/arena（共享 4 KB 池为逻辑分配/引用计数/量化，统一 GPU 缓冲区跨 runtime 装配留 Phase C）；`VirtualMeshWorldDemo` 同资产多实例在流式模式下每个实例再打开一份流式资产副本；大场景需配置 `ringSize`（默认 2048 截断）。
5. **VMR3**：块级 Order-0 静态模型；比 deflate 参考大 ~2.2%；解压耗时 `citadel_1024` +25 ms parse（约 0.4% 整包 decode）；
   `citadel_128` 解析耗时受主机波动干扰（多次采样见 JSON）；压缩比上限守卫对极端合法资产（压缩比 >64× 且 >1 MiB 原文）会拒绝，
   当前 VMT3 元数据远低于此阈值，如未来元数据格式变化需同步调整。
6. **兼容性**：VGC1 v1.1 文件旧 v1.0 解码器按 minor 规则拒绝（明确报错提示升级），新解码器向后读 v1.0；`metadataCodec=3`
   仅在 VMR3 更小时启用，默认 `auto` 在极小资产（如 `cube.vgm` RAW）不改变行为。
7. **测试/门禁**：新示例页未加入 e2e 黄金基线（#1063 负责视觉基线/跨平台）；10M+ 大资产仅在本地复现（不入库）；
   共享主机负载导致基准绝对耗时有波动，建议独占机/CI 复测（#1063）。
8. **截图/证据**：示例页截图位于 PR 评论 `pr-screenshots/1060b/`（commit-pinned raw 链接），不入库；本机 headless Chrome
   为 RTX 3070（NVIDIA Ampere）环境，非跨 GPU 矩阵结论。

---

## 11. 许可与来源声明

- 本 Phase 新增文件（`tools/vgm-offline/{vmr3-codec.mjs,vtc1.mjs,pack-textures.mjs,pbr-procedural.mjs,vwp1-codec.mjs,pack-vwp1.mjs,verify-vwp1.mjs,make-world-demo.mjs}`、
  `packages/virtual-mesh/src/format/{vmr3-decoder.ts,vtc1.ts}`、`src/GPU/texture-upload.ts`、`src/world/{vwp1-format.ts,virtual-world-loader.ts}`、
  `src/logic/VirtualMeshPbr.ts`、`src/shaders/tsl/pbr.ts`、示例页/测试/脚本/基准/文档）均为 feng3d 贡献者原创（MIT），
  未复制 webgpu-virtual-mesh 源码、着色器、脚本或素材。
- 仅借鉴 VM 公开格式与算法思路（WTX1/WMT1/compress-textures.py 的贴图打包/通道压缩思路、VMT3/VMZ8/VGC1 既有契约），
  独立实现且格式自研（VTC1/VWP1/VMR3 布局与 VM 不同，不兼容互换）；`tools/vgm-offline/vgm-meta.mjs` 为既有已登记 Apache-2.0 复用文件
  （M1 已在 `THIRD_PARTY_NOTICES.md`/`scripts/check-license-compliance.mjs` 登记），本批未新增复用文件/第三方素材。
- 示例世界素材全部为程序化生成 + 仓库既有小型 `.vgm` 夹具（无外部大资产/贴图入库）；世界包与贴图资源合计 < 100 KiB 随仓库跟踪确定性生成，
  大资产（citadel_512/1024）仅本地/工作区使用不入库；文档/PR 无本机绝对路径（除验收记录中明确标注的本机截图路径按 §18.3 规则外）。

---

## 12. #1061 Phase B 衔接：PBR 材质/贴图完整整合与阴影/后处理

> 本节记录 #1060 Phase B 的产物在 #1061 Phase B 的消费/升级方式（详细数据与边界见 [virtual-mesh-quality.md](./virtual-mesh-quality.md) §16–§21）。

- **材质/贴图消费升级**：`logic/VirtualMeshPbr.ts` 新增 `createPbrMaterialFromTextures(material, textures, options)`（VWP1 `Vwp1Material` 的 4 贴图 id → `createVtc1TextureData`，缺省通道 1×1 纯色回退；`createVtc1TextureData` 默认 `generateMipmap: true`）与 `createPbrTextureChannel` / `createSolidPbrTextureData` / `createPbrMaterialFromTextures`；`shaders/tsl/pbr.ts` 由最小演示升级为金属度-粗糙度 Cook-Torrance BRDF（GGX + Smith-Schlick + Schlick Fresnel）+ 法线 triplanar（`normalScale`）+ alphaCutoff + occlusionStrength + 环境光/阴影参数；采样器改为 linear/linear/linear mipmap + repeat + maxAnisotropy 4。
- **VWP1 实例材质**：`VirtualMeshWorldDemo` 不再让所有实例共用首个材质，而是按 `inst.materialId` → `world.materials.get(materialId)` → `createPbrMaterialFromTextures` 为每个实例构建各自材质（多材质世界包可直接生效；同一实例内多材质混合留 Phase C）。
- **阴影/后处理/环境光**：WorldDemo 默认开启虚拟几何自阴影（`shadows: true`，`?shadows=0` 关闭）与 HDR 后处理（rgba16float → ACES + sRGB），并通过 `lighting` 传入示例场景方向光/环境色（`lightIntensity 2.4`、`ambientSkyColor/Intensity`、`ambientGroundColor/Intensity`）；`VirtualMeshWorldDemo` 20/20 headless 验收回归通过（多 runtime 共享 View + `shadeOverlay` 下各自 HDR/post 以 `src-alpha` 叠加）。
- **流式分支画质参数修复（#1061/#1059 后续）**：原先 `?streaming=1` 分支调用 `createVirtualMeshScene` 时未传 `shadows/postProcess/triangleCulling`，导致流式下 `?shadows=1&tricull=1` 被静默丢弃（GPU 统计 `shadow.enabled=false`、`triCull=null`，且流式 `shadows=0/1` 截图像素差为 0）；现静态与流式共用 `WORLD_SCENE_OPTIONS`，`?streaming=1&shadows=1&tricull=1` 三 runtime 的 `shadow.enabled=true`（1024²）、`triCull` 生效（world_demo 3 实例输入 2,688/12/127 → 可见 1,128/8/127，`drawArgs=[3,visible,0,0]`，`overflow=0`），流式阴影开/关画面强差异 8,885 px（0.735%），与静态同参数强差异 3,220 px（0.266%，阈值内）；流式收敛 `[true,true,true]`、0 error；`verify-virtual-mesh-streaming-phaseb.mjs` 新增 A2 场景（本地无 10M+ 资产时 35/35 PASS，含 10M+ 为 52/52），Phase A 50/50、WorldDemo 20/20、Phase B quality verify 15/15（未传 `--big`；10M+ 需本地资产）不回归。
- **边界**：VTC1 的 BC1 直传路径仍由 `uploadVtc1ToGpuTexture` 提供（需设备 `texture-compression-bc`）；PBR 数据对象走 CPU 解码 RGBA8 + mip（WebGPU 1.0 Core 必需格式，不依赖可选 BC 特性）；流式模式下 `verifyTriangleCulling()` 的 CPU 参考（CPU 侧 arena 镜像）与逐记录校验未维护，流式验收改用 `getRuntimeStates()` 的 GPU 统计与画面对照（留 Phase C）；完整 cubemap IBL/ForwardRenderer 共享阴影图集留 Phase C。

---

## 13. Phase C 更新（#1060 Phase C）：真实 1K/2K PBR 贴图、AVIF/WTX1 互转评估、BC5/BC4x3 GPU 直传与 mip、VWP1 去重、VMR3 优化

> 本节为 #1060 **Phase C** 的增量交付（Phase B 契约/资源/示例保持兼容，`world_demo.vwp1` 仍 92,480 B / sha256 `57607832…` 不变）；
> 量化数据见 `docs/benchmarks/1060c-assets-bench.{json,csv}`，GPU 证据见 PR 评论 `pr-screenshots/1060c/`。
> 关闭口径：**#1060 保持 OPEN**（Phase C 为部分/主体交付，剩余项见 §13.8）。

### 13.1 交付摘要

1. **VTC1 GPU 直传（BC1/BC5/BC4x3）与完整 mip 链**：`src/format/vtc1-mip.ts` + `src/GPU/texture-upload.ts`
   - `resolveVtc1GpuFormat` 纯函数映射：`BC1_RGB → bc1-rgba-unorm(-srgb)`、`BC5_RG → bc5-rg-unorm`（normal 语义 `requiresNormalReconstructZ=true`，采样 `.rg` 后重建 Z）、
     `BC4X3_RGB → 3 × bc4-r-unorm`（R/G/B 各一张，`textures=[R,G,B]`）、`RAW_RGBA8 → rgba8unorm(-srgb)` CPU 路径；
   - `uploadVtc1ToGpuTexture` 默认生成完整 mip 链（`floor(log2(max(w,h)))+1` 层）：直传 BC 的 level 0 复用原始 payload（逐字节不变），
     level ≥1 在 CPU 侧按同一 encoding 重编码（sRGB 线性空间平均 / normal 单位向量平均归一化）；无 BC feature 或 `preferCompressedGpuFormat:false`
     回退 RGBA8 + CPU 下采样 mip 链；`generateMipmaps:false` / `mipLevels` 可控层数；新增 `baseGpuBytes`/`gpuByteLength`/`mipLevelCount`/
     `mipGenerated`/`mipMs`/`textures`/`formats` 等统计，`dispose()` 销毁 BC4x3 全部 3 张纹理；
   - 修复 GPU 验证发现的 WebGPU 约束：压缩格式 `writeTexture` 的 `copySize` 宽高必须按 4 像素块向上对齐（2×2/1×1 mip 传 4×4），
     行数据按 256 B 对齐（在 headless Chrome 真实 WebGPU 上验证 0 validation error）。
2. **真实 1K/2K 程序化 PBR 贴图集**：`tools/vgm-offline/pbr-procedural.mjs` 在 size > 128 时启用分辨率自适应细节倍频
   （size ≤ 128 输出与 Phase B 逐字节一致，仓库内 4 张 128² VTC1 资源与 `world_demo.vwp1` 不变）；`pack-textures.mjs --size` 上限提升到 2048；
   1K/2K 贴图只写 `tmp/`（不入库）。
3. **VTC1 ↔ PNG ↔ AVIF 互转/评估 + WTX1 世界贴图包**：`tools/vgm-offline/{avif-interop.mjs,wtx1.mjs}`
   - WTX1 容器与 VM `world_<id>.wtex` 布局兼容（12 B 头 + `[u16 urlLen, u16 mimeCode, u32 dataLen, url, bytes]`；mime 0 avif/1 webp/2 jpeg/3 png，
     扩展 16 = `application/x-vtc1`）；`buildWtx1Bundle`/`parseWtx1Bundle`/`verifyWtx1Structure` + CLI `--pack-wtx1/--unpack-wtx1/--verify-wtx1`；
   - VTC1 ↔ PNG 纯 JS 编解码（无依赖；用于与外部工具/视觉对比）；VTC1 ↔ AVIF 通过**可选外部工具链**：
     `@jsquash/avif`（libavif 1.0.1 WASM，Apache-2.0，仅临时安装到 `tmp/` 做离线评估，**不写入仓库 package.json/package-lock**）或系统 `avifenc/avifdec`；
     无工具链时 `--probe`/`loadAvifToolchain` 如实报告不可用，不虚构数字；
   - AVIF 参数对齐 VM `compress-textures.py` 口径：BT.709 4:4:4（jsquash `subsample: 3`）、quality baseColor 62 / normal 66 / orm 58 / emissive 62、
     normal 与「仅 RG 的 ORM」使用 BT.709 Cb-null（`B = round((0.2126R + 0.7152G)/0.9278)` 使 Cb 恒为 0）；ORM 默认保留完整 RGB 三通道（metallic 不丢）。
4. **VWP1 贴图去重/复用与运行时一次解码**：`buildVwp1` 默认按内容 sha256 对相同贴图 blob 去重（共享偏移；仅在 `savedBytes>0` 时写 manifest `dedupe` 字段，
   无重复世界逐字节不变）；`loadVirtualWorldAsset` 按偏移缓存解码结果、重复 id 共享同一解码对象，新增统计
   `textureUniqueCount`/`textureUniqueStoredBytes`/`textureDedupeSavedBytes`。
5. **VMR3 元数据 Phase C 优化**：运行时 `decodeVmr3` 4 路 rANS 展开（去掉逐字节 lane 分支/状态回写，语义与校验完全不变）；离线
   `encodeVmr3({blockSize:'auto'})` 在 `[8192, 16384, 24576]` 中取更小输出（**opt-in**：默认仍 16384，保持 Phase B 逐字节 golden sha `9dcca53a…`/`1841d6c9…` 不变；
   `encodeVgc1({vmr3BlockSize:'auto'})` / `pack-vgc1 --vmr3-block-size auto`）。
6. **大 fuzz / 边缘 / 测试**：fuzz 脚本新增 WTX1 与 PNG 目标（6 目标），实跑 `--iterations 2000 --seed 1060` 0 failure；新增
   `packages/virtual-mesh/test/texturesPhaseC.spec.ts`（10 条）与 `pbr.spec.ts` 更新（4 条）；`vm-asset-pipeline.mjs` 新增 Phase C 64² VTC1→WTX1 回归 3 项检查。

### 13.2 1K/2K 程序化 PBR 贴图量化（Node 22 / CPU，2026-12-17；`1060c-assets-bench.json`）

环境：Windows 10 19045 · i7-10700F 8c16t · 48 GB · Node v22.24.0；共享主机负载会放大绝对耗时，字节/PSNR/比率确定可复现。

| 贴图（1024²） | encoding | RGBA8 B | VTC1 B | 占比 | 压缩比 | PNG B | VTC1 PSNR | 法线角 | 编码 ms | 解码 ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseColor | BC1 | 4,194,304 | 524,352 | 12.50% | 8.00× | 436,041 | 42.58 dB | — | 85.3 | 20.8 |
| normal | BC5 | 4,194,304 | 1,048,640 | 25.00% | 4.00× | 852,644 | 63.26 dB | 0.03°（max 2.07°） | 158.3 | 48.3 |
| orm | BC4x3 | 4,194,304 | 1,572,928 | 37.50% | 2.67× | 499,268 | 58.62 dB | — | 155.6 | 48.8 |
| emissive | BC1 | 4,194,304 | 524,352 | 12.50% | 8.00× | 260,712 | 44.99 dB | — | 75.5 | 20.4 |
| **合计** | — | **16,777,216** | **3,670,272** | **21.88%** | **4.57×** | **2,048,665** | — | — | **474.7** | **138.3** |

| 贴图（2048²） | RGBA8 B | VTC1 B | 占比 | PSNR | 法线角 | 编码 ms | 解码 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| baseColor BC1 | 16,777,216 | 2,097,216 | 12.50% | 42.46 dB | — | 249.7 | 79.0 |
| normal BC5 | 16,777,216 | 4,194,368 | 25.00% | 68.97 dB | 0.00° | 462.2 | 181.8 |
| orm BC4x3 | 16,777,216 | 6,291,520 | 37.50% | 77.89 dB | — | 542.4 | 179.9 |
| emissive BC1 | 16,777,216 | 2,097,216 | 12.50% | 45.19 dB | — | 251.0 | 86.6 |
| **合计** | **67,108,864** | **14,680,320** | **21.88%** | — | — | **1,505.3** | **527.3** |

- 1K/2K 合计同为 21.88%（4.57×）；相对 Phase B 128²（57,600 B / 262,144 B = 21.97%、4.55×）量级一致（>128 细节倍频提升高频细节后占比略降）。
- 生成耗时：1K ≈ 0.85 s、2K ≈ 6.4 s（确定性 hash/value-noise，无随机数/外部素材）；完整数据/每贴图 AVIF 对照见 JSON。
- 1K 总 PSNR/视觉对比图（PNG 侧）可复现：`node tools/vgm-offline/pack-textures.mjs --size 1024 --out tmp/pbr-1k --verify`。

### 13.3 AVIF 4:4:4 互转评估与 WTX1（可选外部工具链；不引入仓库依赖）

工具链探测（`node tools/vgm-offline/avif-interop.mjs --probe`）：本机无系统 `avifenc/avifdec`；评估使用临时目录安装的
`@jsquash/avif@2.1.1`（libavif 1.0.1 WASM，Apache-2.0；`npm install --prefix tmp/avif-toolchain @jsquash/avif@2.1.1`，不入库/不写入
`package.json`/`package-lock`）。`subsample` 语义经 checkerboard 实测：`0/1/2` 为色度下采样（PSNR 6–8 dB），**`3` = YUV 4:4:4（52.9 dB）**。

| 1K 贴图 | VTC1 B | AVIF 4:4:4 B（q/speed6） | VTC1/AVIF 体积比 | VTC1 PSNR | AVIF PSNR | VTC1 法线角 | AVIF 法线角 | VTC1 解码 ms | AVIF 解码 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseColor（BC1 / q62） | 524,352 | 11,156 | 47.0× | 42.58 dB | 42.48 dB | — | — | 20.8 | 135.9 |
| normal（BC5 / q66，Cb-null RG） | 1,048,640 | 15,248 | 68.8× | 63.26 dB | 45.53 dB（RG） | 0.03° | 0.74° | 48.3 | 91.6 |
| orm（BC4x3 / q58，全 RGB） | 1,572,928 | 15,372 | 102.3× | 58.62 dB | 45.23 dB | — | — | 48.8 | 94.5 |
| emissive（BC1 / q62） | 524,352 | 11,933 | 43.9× | 44.99 dB | 44.92 dB | — | — | 20.4 | 70.4 |
| **合计 1K** | **3,670,272** | **53,709** | **68.3×** | — | — | — | — | **138.3** | **392.5** |
| **合计 2K** | **14,680,320** | **95,334** | **154.0×** | — | — | — | — | **527.3** | **1,186.7** |

- **口径结论（不虚报）**：
  - 体积：对平滑/程序化 PBR 内容，AVIF 4:4:4 比 VTC1 小 68×（1K）/154×（2K），PSNR 与 VTC1 同量级（baseColor 42.5 vs 42.6 dB；normal 角 0.74° vs 0.03°，VM 真实素材参考 1.91°）；
    VM 公开的真实照片素材 42.92→20.95 MB（−51.2%、37.5–40 dB、法线 1.91°）为照片级内容，**素材/编码器/分辨率不同，不可直接横比**；
  - 解码/GPU 兼容：VTC1 离线 JS 同步解码 1K 合计 138 ms、可直传 GPU BC 块（4.57× 显存节省，见 §13.4）；AVIF 需要外部编码器（1K 编码 6.5 s、2K 30.6 s，jsquash 单线程 speed 6；VM avifenc `-j2` 更快）与
    CPU/浏览器解码到 RGBA8 后按 `rgba8unorm` 上传（无 WebGPU BC 直传格式），1K 解码合计 393 ms（约 VTC1 的 2.8×）且显存为 RGBA8（+mip 22.37 MB vs 直传 4.89 MB）；
  - 结论：两者定位互补——VTC1 适合可直传、无外部依赖的块压缩资产；AVIF 适合作离线发布/CDN 高压缩源（CPU 解码后上传）。本批实现离线互转与评估，不把 AVIF 引入运行时默认链路。
- **WTX1 世界贴图包**（1K 4×VTC1 + 4×AVIF = 8 条目）：`world_1k.wtx1` **3,724,237 B**（data 3,723,981 B + 头/条目 256 B），
  pack 18.4 ms、parse 7.8 ms、verify 7.8 ms，校验通过；CLI 往返（`--pack-wtx1`/`--verify-wtx1`/`--unpack-wtx1`）实测通过；
  与 VM WTX1 布局兼容（mime 0/1/2/3；VTC1 用扩展码 16 仅用于我方容器/测试）。
- **AVIF→VTC1 互转闭环**（1K baseColor）：AVIF 11,156 B → 解码 → BC1 VTC1 524,352 B（verify true；相对原始 PSNR 42.48 dB；解码 78.9 ms + 编码 63.1 ms）。
- 可复现命令：
  ```bash
  # 可选工具链（仅评估；不写入仓库依赖）
  npm install --prefix tmp/avif-toolchain @jsquash/avif@2.1.1
  node tools/vgm-offline/avif-interop.mjs --probe
  node tools/vgm-offline/avif-interop.mjs --vtc1-to-png tmp/pbr-1k/pbr_baseColor.vtc1 --out tmp/interop/baseColor.png
  node tools/vgm-offline/avif-interop.mjs --vtc1-to-avif tmp/pbr-1k/pbr_baseColor.vtc1 --out tmp/interop/baseColor.avif --jsquash tmp/avif-toolchain/node_modules/@jsquash/avif
  node tools/vgm-offline/avif-interop.mjs --avif-to-vtc1 tmp/interop/baseColor.avif --out tmp/interop/baseColor.vtc1 --encoding 1 --semantic 0 --color-space 0 --jsquash tmp/avif-toolchain/node_modules/@jsquash/avif
  node tools/vgm-offline/avif-interop.mjs --pack-wtx1 <spec.json> --out tmp/interop/bundle.wtx1
  node tools/vgm-offline/avif-interop.mjs --verify-wtx1 tmp/interop/bundle.wtx1
  # 也可用系统 avifenc/avifdec（自动探测 PATH）
  ```

### 13.4 GPU 直传 / mip / 真实渲染验收（headless Chrome WebGPU；`verify-virtual-mesh-textures-phasec.mjs`）

环境：Chrome 159 headless（`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --disable-gpu-sandbox --no-sandbox`），
NVIDIA RTX 3070（Ampere），1440×840 viewport/DPR=1，1024² 程序化 PBR 贴图，**27/27 checks PASS**，0 console/page/validation error。

| 1K 贴图 | 直传格式（BC feature） | 直传 base / 完整 mip 显存 | 回退 RGBA8 base / 完整 mip | 直传 mip 层数 |
|---|---|---:|---:|---:|
| baseColor | `bc1-rgba-unorm-srgb` | 524,288 / 699,064 B | 4,194,304 / 5,592,404 B | 11 |
| normal | `bc5-rg-unorm`（`requiresNormalReconstructZ=true`） | 1,048,576 / 1,398,128 B | 4,194,304 / 5,592,404 B | 11 |
| orm | 3 × `bc4-r-unorm` | 1,572,864 / 2,097,192 B | 4,194,304 / 5,592,404 B | 11 |
| emissive | `bc1-rgba-unorm-srgb` | 524,288 / 699,064 B | 4,194,304 / 5,592,404 B | 11 |
| **合计** | — | **3,670,016 / 4,893,448 B** | **16,777,216 / 22,369,616 B** | — |

- 显存：直传完整 mip 链 4,893,448 B vs 回退 RGBA8 22,369,616 B = **4.57× 节省（17,476,168 B）**；mip 链相对 base 为 1.333×。
- 上传/mip 耗时（每次上传 3 次取中位合计）：直传 301.9 ms（其中 mip 生成/重编码 287.8 ms）；回退 237.6 ms（mip 下采样 106.7 ms）。
  直传路径 CPU 侧 BC mip 重编码比 RGBA8 下采样慢 ~181 ms（4 张 1K 合计），换来 4.57× 显存节省；该 mip 计算可在 Worker/离线预生成分摊（风险见 §13.8）。
- 渲染 PSNR（直传 BC vs RGBA8 CPU 回退，256×256，含 mip 链差异）：baseColor **35.17 dB**（maxDiff 33）、normal **51.32 dB**（maxDiff 4）、
  ORM **43.69 dB**（maxDiff 13）、PBR-lite 合成 **36.11 dB**（maxDiff 28）；四象限 mosaic 整体 **40.89 dB**。
- mip 效果：256×256 输出、uv×16 平铺缩小（采样 mip6）；线性 mip 链相对 CPU box 参考 **33.31 dB**，仅 level 0 **23.15 dB**（+10.16 dB）；
  mip 与 no-mip 画面 PSNR 22.77 dB（差异显著）。
- 截图（本地 `tmp/vm-texture-evidence/`，已随 PR 上传 `pr-screenshots` 分支 `1060c/`，commit-pinned raw 嵌入 PR 正文；不入库）：
  - `mosaicDirect.png`（512×512；四象限：baseColor BC1 / normal BC5 重建 Z / ORM BC4x3 / PBR-lite 光照；nonBg 100%、159 色桶）；
  - `mosaicFallback.png`（512×512；同一场景 RGBA8+mip 回退；nonBg 100%、131 色桶）；
  - `mipComparison.png`（512×256；左 no-mip 走样 / 右 mip 线性过滤；nonBg 100%、21 色桶）；
  - `report.json`（27/27 checks + 每贴图上传耗时/显存/PSNR/mip 指标）。
- 可复现命令：`node scripts/verify-virtual-mesh-textures-phasec.mjs --out tmp/vm-texture-evidence`（需 Chrome/Playwright；无可见窗口）。
- 边界：该脚本直接消费 `packages/virtual-mesh/src/GPU/texture-upload.ts` 与 WebGPU 采样（含 BC5 normal 重建 Z / BC4x3 三通道 / BC1 sRGB），
  **未改** #1061 Phase B 引擎 PBR 路径（`createVtc1TextureData` 仍走 RGBA8 + `generateMipmap`，WebGPU 1.0 Core 兼容）；把引擎 `Texture` 对象升级为可选 BC 直传为后续项。

### 13.5 VWP1 贴图去重/复用（1K 世界包基准）

- 打包：`buildVwp1` 新增 `dedupeTextures`（默认 true）：对相同 sha256 的贴图条目共享同一 64 B 对齐 blob 偏移；`header.totalTextureBytes` 与
  `breakdown.texturesBytes` 为去重后存储字节，新增 `dedupe` 统计（`textureEntries/uniqueTextures/duplicateEntries/logicalBytes/storedBytes/savedBytes`）
  与 `breakdown.texturesLogicalBytes`；仅在 `savedBytes > 0` 时写 manifest `dedupe` 字段，故 **Phase B `world_demo.vwp1` 逐字节不变（92,480 B / sha256 `57607832…`）**；
  `verify-vwp1`/`parseVwp1` 对共享偏移条目逐条校验 CRC/sha256/magic 通过。
- 运行时：`loadVirtualWorldAsset` 以 `entry.offset` 缓存 `decodeVtc1` 结果，重复贴图 id 共享同一 `Vtc1DecodedTexture` 对象；
  新增统计 `textureUniqueCount` / `textureUniqueStoredBytes` / `textureDedupeSavedBytes`（`textureStoredBytes`/`textureRawBytes` 保持 Phase B 口径/唯一内存口径）。
- 1K 基准（1 个 cube VGC1 + 7 个贴图条目 = 4 唯一（1K BC1×2/BC5/BC4x3）+ 3 个重复 + 2 材质/2 实例）：
  - 去重后 **3,676,992 B** vs 不去重 **5,774,144 B**（文件 **−2,097,152 B / −36.3%**；`dedupeStats.savedBytes = 2,097,344 B` 逻辑 blob 节省，文件差含对齐/manifest 变化）；
  - 打包 462.4 ms（不去重 456.0 ms，去重约 +6.5 ms）、`verify-vwp1` 21.5 ms、运行时 `parseVwp1` 13.1 ms、唯一 blob 偏移 4（7 条目共享）。
- 多材质：从 Phase B 已支持（`instance.materialId` → `Vwp1Material`）；本批 1K 世界包 2 材质/2 实例验证通过，实例旋转/非均匀缩放/同实例多材质仍为后续。

### 13.6 VMR3 元数据 Phase C 优化与量化

- **运行时解码展开（默认生效，字节格式不变）**：`decodeVmr3` 将 4 路 rANS 解码按 4 符号展开，消除逐字节 lane 分支与状态回写；16 KB 块/尾部字节走原尾循环，
  校验（频次和/终态/载荷长度/CRC/尾随/安全上限）全部保留。`citadel_1024` 元数据（3,620,922 → 2,445,359 B）：
  - 独立 5 次对比（Phase B 同算法离线循环 vs Phase C 运行时展开）：**34.80 ms → 24.07 ms（1.45×）**；
  - bench 预热后 9 次中位：**31.02 ms → 23.96 ms（1.29×）**；另一次共享主机负载运行 56.83 → 41.79 ms（**1.36×**，绝对值随负载放大、相对加速稳定）；
  - `citadel_128` 元数据仅 56 KB（单次 0.65–1.59 ms 量级，受调度/预热抖动影响），不用于宣称加速。
  - 运行时 `parseVgc`（含 VMR3 解压 + VMT3 还原）：`citadel_1024` VMT3 43.8–154.8 ms / VMR3 68.5–177.3 ms（多次运行/共享主机负载波动），
    **VMR3 额外开销稳定在 ~22–25 ms**（约占全包 decode 0.4%，与 Phase B +25 ms 同量级）；`citadel_128` VMT3 ~2.6–2.9 ms / VMR3 ~4.1–6.2 ms（抖动）。
- **`blockSize:'auto'`（opt-in，格式兼容）**：`encodeVmr3` 允许 `blockSize:'auto'`，在 `[8192,16384,24576]` 中编码并取最小输出；`encodeVgc1({vmr3BlockSize:'auto'})`、`pack-vgc1 --vmr3-block-size auto`。
  **默认仍 16384**，`citadel_128` 默认 sha256 `9dcca53a…`（1,254,817 B）与 `vmt3` Phase A sha256 `1841d6c9…` 逐字节不变。
  | 资产 | VMT3 元数据 B | VMR3 默认(16384) B | VMR3 auto B（选中 blockSize） | auto 节省 | auto 总包 B | 总包占比 |
  |---|---:|---:|---:|---:|---:|---:|
  | citadel_128 | 56,295 | 45,758 | 44,660（8192） | −1,098 B（−2.40%） | 1,253,729（原 1,254,817，−1,088 B） | 50.80% → 50.75% |
  | citadel_1024 | 3,620,922 | 2,445,359 | 2,442,145（24576） | −3,214 B（−0.13%） | 62,815,096（原 62,818,296，−3,200 B） | 40.74% |
  - 编码额外耗时：`auto` 需多试 2 个 blockSize（`citadel_1024` 约 +40–80 ms，相对 ~7.5 s 编码 <1.2%）；`citadel_128` 约 +8 ms。
  - 更强建模（Order-1/列级语义编码、免重组 VGS1→VMZ8 直解）未做，留后续。

### 13.7 测试、fuzz、基准与门禁

- **新增/更新测试**：`packages/virtual-mesh/test/texturesPhaseC.spec.ts` 10 条（mip 链/重编码与离线逐字节一致/下采样/显存口径/GPU 上传直传与回退/WTX1/PNG+AVIF 互转管线/VWP1 去重/VMR3 展开与 auto/程序化贴图 128 不变与 256 质量）；`pbr.spec.ts` 4 条更新（BC5/BC4x3 直传、BC4x3 3 纹理、无 BC 回退、显存/格式解析）；
  本包全量 `vitest run packages/virtual-mesh`：**32 passed files + 3 skipped (35) / 247 passed + 3 skipped (250)**（Phase B 末 28 passed files/199+2；本批新增 1 文件 10 条，其余为合并基线已有测试）。
- **fuzz**：`node scripts/fuzz-virtual-mesh-codec.mjs --iterations 2000 --seed 1060 --json tmp/fuzz-phasec.json` → 目标 VGC1/VMR3/VTC1/VWP1/WTX1/PNG，2000 次 accepted 454 / rejected 1546 / **failures 0**（确定性）；CI 默认 300 次仍可用。
- **基准**：`node scripts/bench-virtual-mesh-textures-phasec.mjs --out docs/benchmarks/1060c-assets-bench.json --jsquash <dir> --sizes 1024,2048 --iterations 3 --browser-report tmp/vm-texture-evidence/report.json --citadel1024 <path>`（大资产不入库，缺失自动跳过；AVIF 工具链缺失时如实 `avifToolchain.available=false`）。
- **CI**：`scripts/vm-asset-pipeline.mjs` 新增 Phase C 64² PBR → VTC1 4 通道 → WTX1 校验/回环 3 项检查（纯 JS、零 npm 依赖），原有 Phase A/B golden（citadel_128 v1.1 1,254,817 B / v1.0 1,265,377 B、world_demo 92,480 B）与 handoff/e2e 断言不变。
- **完整覆盖率/门禁读数**：见 `docs/CI.md` §1.3 与 PR body（以 CI 账本为准）。

### 13.8 AC / Phase C 状态表（如实标注）

| AC / Phase C 要求 | 状态 | 证据 / 说明 |
|---|---|---|
| 真实 1K/2K PBR 贴图集（baseColor/normal/ORM/emissive）与 VTC1/BC 压缩率/画质 | **已达成（程序化 1K/2K）** | §13.2；1K/2K 合计 21.88%（4.57×）、PSNR 42.46–77.89 dB、法线角 0.03°/0.00°（max 2.07°）；大资产只写 `tmp/` 不入库；**外部扫描/照片级素材与素材托管未做** |
| AVIF/WTX1 类格式互转/评估与口径对比（体积/解码/GPU 兼容） | **已达成（评估+最小互转；可选外部工具链）** | §13.3；VTC1↔PNG↔AVIF、WTX1 pack/unpack/verify、AVIF→VTC1 闭环；1K AVIF 53,709 B（68.3× 于 VTC1）/PSNR 42–45 dB；**未引入仓库重型依赖**；AVIF 默认运行时链路未接入（评估结论为互补定位） |
| BC5/BC4x3/BC1 GPU 直传 + mip 生成/采样/fallback + 真实渲染验证 | **已达成（上传辅助 + 独立 WebGPU 渲染验证）** | §13.4；`resolveVtc1GpuFormat`/`uploadVtc1ToGpuTexture` 完整 mip（11 层）；真实 Chrome WebGPU 27/27 PASS、0 validation error；直传 vs 回退渲染 PSNR 35.17–51.32 dB；mip 33.31 vs 23.15 dB；显存 4.89 MB vs 22.37 MB（4.57×）；**引擎 #1061B PBR 路径仍 RGBA8+mip，未切换 BC 直传**（后续） |
| VWP1 多材质/贴图/实例打包完善（复用/去重/压缩） | **已达成（去重/复用/多材质；实例变换边界保留）** | §13.5；1K 世界 7 条目→4 唯一、−36.3%（−2,097,152 B），运行时一次解码共享对象；world_demo 字节不变；**实例旋转/非均匀缩放/同实例多材质未做** |
| VMR3 元数据进一步优化/避免重复重组（量化收益 vs Phase B） | **部分达成（解码 1.29–1.45× + blockSize auto 小幅省字节；更强建模未做）** | §13.6；默认格式/字节兼容；auto 为 opt-in；更强 Order-1/列级建模与免重组直解留后续 |
| 大 fuzz/边缘（损坏/截断/非法输入/极端尺寸/纹理格式错误） | **已达成（Phase C 范围）** | 2000 次 6 目标 0 failure；`texturesPhaseC.spec.ts` 10 条覆盖 mip 边缘/非法尺寸/损坏 PNG/WTX1/VWP1 去重/VMR3 尾字节；跨机/跨 GPU 矩阵归 #1063/#1065 |
| 量化基准/测试/文档/证据与 PR 验收 | **已达成（Phase C 部分）** | `1060c-assets-bench.{json,csv}`、`verify-virtual-mesh-textures-phasec.mjs` 27/27 与 3 图（`pr-screenshots/1060c/`）、文档同步、`vm-asset-pipeline` Phase C 3 检查；CI 状态与链接可达性表见 PR 正文 |

**关闭口径**：#1060 仍 **OPEN**（本 PR 为 Phase C 部分/主体，不关闭 issue；`Refs #1060`）。剩余：真实/照片级 PBR 素材来源与许可/托管、AVIF 默认运行时/离线发布链路决策、引擎 PBR 纹理对象 BC 直传与 GPU mip 预生成/Worker 分摊、VMR3 更强建模与免重组直解、VWP1 实例旋转/非均匀缩放/同实例多材质、跨 GPU/移动端矩阵与 CI 端到端（归 #1063/#1065）、与 VM 同资源 1:1 AVIF 对照（归 #1075）。

### 13.9 风险与后续

1. **AVIF 工具链非仓库依赖**：评估使用临时安装的 `@jsquash/avif`；若要进入常规 CI/发布链路需决策是否允许 devDependency（8.4 MB WASM，Apache-2.0）或使用外部 `avifenc` 预生成 + 缓存（部署/许可需评审）。
2. **程序化素材 vs 真实照片素材**：1K/2K 为确定性程序化砖墙（含细节倍频），AVIF 压缩优势在平滑内容上被放大；真实扫描素材应重跑基准并标注来源/许可（不入库）。
3. **直传 mip CPU 成本与内存峰值**：4 张 1K 直传 mip 重编码 ~288 ms（单次 3 次上传中位），且 mip 链生成临时 RGBA/块缓冲；后续可在 Worker/离线预生成 VTC1 mip 容器，或将引擎 PBR 路径切换为可选 BC 直传并复用 GPU 上传。
4. **BC4x3 需 3 张纹理/3 次采样**：ORM 用 3×`bc4-r-unorm`（显存 2× 于 RGBA8），比 RGBA8 省 2× 但采样绑定增至 3 纹理；也可评估 BC5(RG)+BC4(B) 两纹理方案（未做）。
5. **VMR3 优化**：blockSize auto 对 1024 仅 −0.13% 元数据（−3,214 B），收益有限；默认保持 16384 避免 golden/阈值漂移；更强建模才可能接近/超过 deflate。
6. **基准环境**：Node/CPU 与 headless Chrome RTX 3070 单机口径，共享主机负载使绝对耗时波动；GPU 上传/mip 耗时以同机相对倍率为主，跨 GPU 由 #1063 矩阵补齐。
