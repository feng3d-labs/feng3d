# 虚拟几何 VGC1 压缩分片容器与编解码契约（M2 #1060 Phase A + Phase B v1.1 元数据熵压缩）

> **Phase B 更新（2026-12-17）**：新增 VGC1 `minorVersion=1` 与 `metadataCodec=3`（VMR3：VMT3 payload 分块静态 rANS4
> 熵压缩），v1.0 既有语义/字节布局不变；解码器向后兼容 v1.0/v1.1。详见本文件 §12 与
> [virtual-mesh-world.md](./virtual-mesh-world.md)（VTC1 贴图容器 / VWP1 多资产世界包 / 量化与 AC 表）。

> 状态：**现行**。本文件是 feng3d 虚拟几何 M2 压缩/分片格式的契约规范与 Phase A 实现/量化/验收证据：
> 定义 **VGC1（Virtual Geometry Compressed container v1）** 单文件自包含分片容器、离线编码器、运行时解码 API、
> 与 #1059 流式 HTTP Range / 页缓存的页与分片边界契约、错误/版本/兼容策略，以及相对原型 `.vgm` v3 的压缩率、
> 编码/解码耗时、吞吐与内存实测数据。

- 关联 issue：[feng3d-labs/feng3d#1060](https://github.com/feng3d-labs/feng3d/issues/1060)（M2 里程碑 #11，Phase A：格式与分片契约 + VGS1/rANS 最小闭环）；下游 [#1059](https://github.com/feng3d-labs/feng3d/issues/1059)（流式加载/页缓存）、[#1065](https://github.com/feng3d-labs/feng3d/issues/1065)（单元/边缘测试）。
- 分支：`feat/virtual-mesh-m2-codec`（基于 `origin/master` `fe3a696d5`）。
- 上游输入：M1 资产格式/管线见 [virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md)（`.vgm` v3 / VMZ8 / VMT3 / VGS1），运行时见 [virtual-mesh-runtime.md](./virtual-mesh-runtime.md)。
- 参考项目：`webgpu-virtual-mesh`（Apache-2.0，锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`）；仅借鉴 VGS1/VMT3 公开格式与 rANS/Edgebreaker 编码思路，**未复用/搬运其运行时源码或大资产**；许可声明见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
- Phase A 非目标（留后续）：贴图 AVIF/WTX1 与真实 PBR 资产管线、多资产/整站 WMT1 打包（#1060 Phase B）；HTTP Range 服务器/Worker 解码池/GPU 页池/淘汰/feedback/DAG 驻留（#1059）；Hi-Z/Visibility Buffer/材质解析（#1061）；编辑器集成（#1062）；CI 资产构建/e2e 视觉基线/跨 GPU 矩阵（#1063）；发布与文档站（#1064）。

---

## 1. 目标与结论摘要

1. **格式与分片契约**：新增单文件自包含容器 **VGC1 v1.0**（扩展名 `.vgc`，magic `VGC1`）：256 B 头 + 64 B 对齐的码本/元数据/页目录/slice 目录/物理顺序表/根页数据/slice 载荷；支持 CRC32 完整性校验、版本/兼容策略、页级与 slice 级随机访问；**每个 slice 可独立按 HTTP Range 字节段解码**（默认 4 页/slice），与 #1059 的 `?r=start-end`/页缓存边界兼容。
2. **压缩方案**：保持 `.vgm` v3 的元数据语义与 VMZ8 GPU 页载荷布局不变；非根页按 `(LOD 降序, 3D-Hilbert 质心升序)` 物理重排后逐页编码为 **VGS1 记录**（静态码本 4 路交错 rANS4 11-bit + 6 上下文 Order-1 rANS + rawBits 原样透传）；元数据优先使用 **VMT3**（列式量化，且可回退为无损 RAW `.vgm` 元数据前缀）；根页保留原始 VMZ8 存于 RootData。
3. **离线编码器 + 运行时解码器**：`tools/vgm-offline/vgc-codec.mjs`（+ `pack-vgc1.mjs` CLI、`verify-vgc.mjs` 独立校验器）与 `packages/virtual-mesh/src/format/{vgc-format.ts, vgs1-decoder.ts, vgc-decode.ts}`；`loadVirtualMeshAsset` 自动嗅探 `.vgc` 并走同一管线；**每个页的解码 GPU 载荷与原 `.vgm` VMZ8 解码逐字节一致（bit-exact）**。
4. **压缩率（相对原型 `.vgm`）**：`citadel_1024`（12,582,912 源三角，147.05 MiB `.vgm`）→ **63,993,848 B（61.03 MiB，41.50%，2.41×）**；`citadel_512` 36.85 MiB → 16.62 MiB（45.10%，2.22×）；`citadel_128` 2.36 MiB → 1.21 MiB（51.22%，1.95×）。页记录（VGS1）字节数与 M1 `pack-static-min` 的 VGS1 完全一致（`citadel_1024` 59,628,731 B）；元数据为原始前缀的 18.9%。
5. **解码吞吐（Node 22/CPU 口径）**：`citadel_1024` `.vgm` 全页 VMZ8 解码 4,118.7 ms（38.47 MB/s 解码载荷）vs `.vgc` 5,412.3 ms（29.27 MB/s，耗时 1.314×，全部 11,708 页 bit-exact）；离线编码 5.01 s（编码器峰值 RSS 486.5 MiB）；单 slice Range 独立解码中位 3.1–4.1 ms（12 个抽样 slice，含 4 页）。
6. **测试/契约**：新增 13 项 vitest 用例（往返/分片边界/确定性/截断/损坏/非法输入/运行时接入）；现有 15 项测试未改动，共 28 项全绿；`loadVirtualMeshAsset` 对 `.vgc` 端到端可用。`.vgm` v3 读取路径保留为回退，未改无关文件。

---

## 2. 设计决策与边界

| 项 | 决策 / 说明 |
|---|---|
| 是否与 VM 二进制格式兼容 | **不追求同一 `.vgs`/`VMS1` 文件双向兼容**：容器改为自包含 VGC1（带索引/分片/校验/版本/对齐），但**页记录与码本布局与 VGS1 兼容**（离线 `pack-static-min` 的 VGS1 页记录可直接对照；实测两者 VGS1 载荷字节数一致）。VMT3 元数据由现有 `tools/vgm-offline/vgm-meta.mjs` 生成（M1 已登记的 Apache-2.0 vendor 文件）。 |
| 为什么自研容器 | #1059 需要「HTTP Range 分片 + 页缓存 + Worker 解码 + 完整性/版本」的明确契约；VM 的 `vgs` 裸流 + gzip `vmt3.gz` + `wmeta` 多文件结构缺少分片头/独立校验/对齐/随机访问索引，且 gzip 元数据在浏览器端需异步解压。VGC1 把索引/元数据/根页放文件前部、slice 64 B 对齐并带 CRC，使引导只需读索引、按需 Range 取 slice。 |
| 元数据编码 | 首选 **codec 1 = VMT3**（列式量化 + 变长组/依赖 + 转置 16/32-bit 数组；相对原始 19.1 MB 前缀压缩到 3.62 MB，18.9%）；当 VMT3 无法表示（如仅根页的 `cube.vgm`：根组 cullSphere 半径超出 `0.87·maxExt` 量化范围）时回退 **codec 2 = RAW prefix**（原 `.vgm` 元数据前缀，无损；`cube.vgm` 实测走 RAW）。解码器同时支持两者。 |
| 页数据编码 | 根页（常驻、启动即需）保留原始 VMZ8 存 RootData；非根页压缩为 VGS1 记录（静态码本 4 路 rANS4 + Order-1 rANS Edgebreaker + rawBits）。根页不参与 rANS 编码（根页仅约 15 KB，且体积占比 <0.03%）。 |
| 截图/可视化 | 本任务只改格式/编解码/离线工具/核心解码 API 与测试，**无 UI/渲染改动**，按验收规范截图不适用；证据为 CLI/测试输出、基准 JSON/CSV/SVG 图表与运行日志。 |
| 运行时接入 | `loadVirtualMeshAsset` 读取首 4 字节嗅探 `VGC1` magic：走 `parseVgc` + `decodeAllVgcPages`；否则保持原 `parseVgm` + `decodeAllVmz8Pages`。`VirtualMeshLoadStats` 字段与下游（示例/基准脚本）不变；`@feng3d/virtual-mesh` 导出新增 codec API。 |

---

## 3. VGC1 v1.0 二进制格式规范

通用约定：little-endian；`u8/u16/u32/u64` 无符号整数、`f32` IEEE-754；所有多字节字段按声明宽度对齐于自身偏移；所有段起始偏移与 slice 起始偏移按 **64 B** 对齐（段间填充字节写 0，解码器忽略填充内容）；校验和统一为 **CRC-32/ISO-HDLC**（poly `0xEDB88320`，init `0xFFFFFFFF`，xorout `0xFFFFFFFF`；空字节序列 CRC=0）。

### 3.1 文件总体布局

```text
offset 0       Header (256 B, 64 B 对齐)
codebookOffset Codebook blob（K 个静态码本；空资产 0 B）
metadataOffset Metadata payload（VMT3 无根页 slice，或 RAW .vgm 元数据前缀）
pageDirOffset  PageDir[totalPages]（32 B × P，逻辑 pageId 顺序）
sliceDirOffset SliceDir[sliceCount]（32 B × S，物理顺序）
physOrderOffset PhysOrder[nonRoot]（u32 × (P-R)；rank → logical pageId）
rootDataOffset RootData（rootPages 个原始 VMZ8 blob 连续拼接，无页间填充）
sliceStart     Slice[0..S-1]（各 64 B 对齐；每个 slice = 32 B 头 + ≤pagesPerSlice 条 VGS1 记录）
```

**顺序与流式引导**：Header 给出所有段绝对偏移与长度；码本/元数据/目录/物理顺序/根页均在 slice 载荷之前，因此流式客户端可先取 Header + 索引/元数据（#1059 可一次 Range 或分几次），再按需按 slice 取载荷；非根页解码不依赖其它 slice 字节。文件尾为最后一个 slice 末端（`fileBytes` 精确等于文件长度，截断/多余尾部即报错）。

### 3.2 Header（256 B，offset 0）

`headerCrc32` 覆盖 Header 字节 `[0, 248)`（即不含 248..251 本身与保留字段 252..255）。

| 偏移 | 大小 | 类型 | 字段 | 说明 |
|---:|---:|---|---|---|
| 0 | 4 | u32 | `magic` | `0x31434756`（ASCII `VGC1`） |
| 4 | 2 | u16 | `majorVersion` | `1`（不兼容变更递增；解码器仅接受 1） |
| 6 | 2 | u16 | `minorVersion` | `0`（向后兼容新增递增；当前解码器支持 ≤0） |
| 8 | 4 | u32 | `flags` | bit0 `HAS_UVS`、bit1 `POS15`（`posBits==15`）、bit4 `VMZ8`（必须为 1）、bits8..12 `posBits`（来自 `.vgm` 头 flags）；其它位保留，未知位置 1 即拒绝 |
| 12 | 4 | u32 | `totalClusters` | 簇总数 N |
| 16 | 4 | u32 | `totalPages` | 页总数 P |
| 20 | 4 | u32 | `rootPageCount` | 根页数 R（1 ≤ R ≤ P；pageId 0..R-1 为根页） |
| 24 | 4 | u32 | `maxLodLevel` | 最大 LOD |
| 28 | 4 | u32 | `sourceTriangleCount` | 源三角形数 |
| 32 | 4 | u32 | `sourceVertexCount` | 源顶点数 |
| 36 | 4 | u32 | `totalDagTriangles` | DAG 三角形合计 |
| 40 | 4 | u32 | `maxPageBytes` | 单页解码载荷上限（16,384） |
| 44 | 4 | u32 | `totalGroups` | 组数 G |
| 48 | 4 | u32 | `totalGroupDeps` | 父组依赖总数 |
| 52 | 4 | u32 | `rootGroupId` | 根组 id |
| 56 | 4 | u32 | `numCodebooks` | 静态码本数 K（非根页 >0 时 1..5；仅根页资产为 0） |
| 60 | 4 | u32 | `pagesPerSlice` | 每 slice 最多页数（默认 4；1..65535） |
| 64 | 8 | u64 | `fileBytes` | 精确文件总字节数（截断/多尾检测） |
| 72 | 8 | u64 | `metadataOffset` | 元数据段偏移（64 B 对齐） |
| 80 | 4 | u32 | `metadataStoredBytes` | 元数据段存储字节 |
| 84 | 4 | u32 | `metadataRawBytes` | 源 `.vgm` 元数据前缀字节（`pageDataOffset`，统计用） |
| 88 | 8 | u64 | `codebookOffset` | 码本段偏移（=256） |
| 96 | 4 | u32 | `codebookBlobBytes` | 码本段字节 |
| 100 | 4 | u32 | `sliceCount` | slice 数 S = nonRoot==0 ? 0 : ceil((P-R)/pagesPerSlice) |
| 104 | 8 | u64 | `sliceDirOffset` | SliceDir 偏移 |
| 112 | 8 | u64 | `pageDirOffset` | PageDir 偏移 |
| 120 | 8 | u64 | `rootDataOffset` | RootData 偏移 |
| 128 | 4 | u32 | `rootDataBytes` | RootData 字节（= 根页 VMZ8 wire 字节和 = VMT3 `rootTotalBytes`） |
| 132 | 4 | u32 | `metadataCrc32` | 元数据段 CRC32 |
| 136 | 4 | u32 | `codebookCrc32` | 码本段 CRC32 |
| 140 | 4 | u32 | `sliceDirCrc32` | SliceDir 段 CRC32 |
| 144 | 4 | u32 | `pageDirCrc32` | PageDir 段 CRC32 |
| 148 | 4 | u32 | `rootDataCrc32` | RootData 段 CRC32 |
| 152 | 4 | u32 | `pageRecordFormat` | 页记录格式：`1` = VGS1（当前唯一支持） |
| 156 | 4 | u32 | `metadataCodec` | 元数据编码：`1` = VMT3（无根页 slice），`2` = RAW `.vgm` 元数据前缀 |
| 160 | 16 | 4×f32 | `aabbMin[4]` | 世界 AABB 最小点（w 未用，写 0） |
| 176 | 16 | 4×f32 | `aabbMax[4]` | 世界 AABB 最大点（w 未用，写 0） |
| 192 | 8 | u64 | `totalCompressedPageBytes` | 非根页 VGS1 记录字节合计 |
| 200 | 8 | u64 | `totalDecodedBytes` | 全部页解码载荷字节合计 |
| 208 | 8 | u64 | `physOrderOffset` | PhysOrder 段偏移（64 B 对齐） |
| 216 | 4 | u32 | `physOrderBytes` | 物理顺序表字节 = nonRoot × 4 |
| 220 | 4 | u32 | `physOrderCrc32` | 物理顺序表 CRC32 |
| 224 | 4 | u32 | `headerBytes` | 固定 256 |
| 228 | 4 | u32 | `alignment` | 固定 64 |
| 232 | 16 | — | reserved | 写 0，解码器忽略 |
| 248 | 4 | u32 | `headerCrc32` | CRC32(Header[0..248)) |
| 252 | 4 | u32 | reserved | 写 0，解码器忽略 |

### 3.3 Codebook blob

K 个静态码本的连续序列化（与 VGS1 码本一致）；空资产 `numCodebooks=0` 且段长 0。每个码本：

- 对 18 条 rANS4 流 `R4_CHUNKS = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]`（按序）：
  - `tag u8`：`0` = 该流为空（无频次表）；`1` = 下一字节 `nSym-1`（1..256）；`2..255` 保留兼容旧格式（`nSym=tag`）；
  - 对每个出现符号（升序）：`symbol u8`、频次 `u8`（`f<128` 单字节 `f`；否则首字节 `(f & 0x7f) | 0x80` + 次字节 `f >>> 7`，支持到 2048）；
  - 解码器按 `acc` 顺序展开 2048 项 LUT：`lut[acc+j] = symbol | (freq << 8) | (j << 20)`；所有符号频次和必须 == `RANS4_M = 2048`，否则报错。
- Order-1 流（chunk 1 = Edgebreaker 6 符号）：6 个上下文，每个：`mask u8`（bit s 表示符号 s 出现，`0..5`），随后按符号升序每个 `freq-1 u8`（频次 1..256，和必须 == `RANS1_M = 256`）；LUT `r1Lut[(ctx<<8)+acc+j] = symbol | (freq << 4) | (j << 16)`。
- 码本 blob 必须恰好被解析完（无尾随字节）；截断/频次越界/频次和错误/非法数量均抛 `VGS1` 错误。

### 3.4 Metadata payload

#### codec 1：VMT3（无根页 slice）

由 `tools/vgm-offline/vgm-meta.mjs` 的 `buildVmt3MetaBuffer` 生成，**去掉末尾 `rootTotalBytes` 的根页原始 slice 后**存入 VGC1（根页字节改放 RootData；`VMT3[4..8) = rootTotalBytes` 必须等于 `header.rootDataBytes`；`VGC1.pageEntries` 的页/簇/解码大小/LOD 必须与 VMT3 页表一致）。布局（与 `vgm-meta.mjs` 逐字节对应）：

1. `VMT3` 头 16 B：`magic 'VMT3'`、`rootTotalBytes u32`、`chRealCount u32`、保留 u32；
2. 原 `.vgm` FileHeader 128 B（校验 VGM3/version/计数/AABB 与 VGC1 头一致）；
3. 固定列（顺序固定）：`pageWireBytes`（u32 转置 ×P）、`qx,qy,qz,qr,qe`（u16 转置 + 差分 ×G）、`pageDecWords`（u16 转置 ×P）、`pageClCount`（u16 转置 ×P）、`offDelta`（u16 转置 ×N）、`c8x,c8y,c8z`（int8 ×N）、`c8r`（u8 ×N）、`pageLod`（u8 ×P）、`grpDepCount`/`grpLod`（u8 ×G）、`coneX/Y/Z/C`（u8 ×N ×4）、`nv`/`nt`（u8 ×N ×2）、`chHas`（u8 ×ceil(N/8)）；
4. 变长列（zigzag varint，逐个累计还原）：`grpPageDelta`（G）、`flatDepsDelta`（deps）、`ownGDelta`（N）、`chReal`（chRealCount）；列尾必须恰为元数据段末尾。

反量化/还原公式（与 `vgm-meta.mjs` 编码侧严格对应；文档化容差）：

- 组球：`ext = max(aabbMax - aabbMin, 1e-5)`（double）；`dqX[g] = aMin.x + qx[g]/65535 * ext.x`（y/z 同）；`dqR[g] = uf16ToF32(qr[g])`（`f32ToUf16(fr + cErr, ceil)`，**保守向上取整**）；`dqE[g] = uf16ToF32(qe[g])`；`uf16`：`0→0`、`0xfffe→1e30`、`0xffff→-1`、其它为 6-bit 指数 + 10-bit 尾数的 f16-like 值（无符号）。
- 簇 cullSphere：`isRoot = (ownG == rootGroupId)`；`ref = isRoot ? AABB 中心 : 组球中心`；`sc = max(isRoot ? 0.87·maxExt : dqR[ownG], 1e-5)`；`center = ref + (c8/127)·sc`（各轴）；`radius = (c8r/255)·sc`。半径编码取 `ceil((原半径 + 中心量化误差)/sc·255)`，因此**半径不缩小（保守，无假剔除）**。
- 簇 ownSphere/ownError：`childGroupId != 0xffffffff` 时取该子组组球/组误差；`== 0xffffffff`（LOD0 叶簇）时 `ownSphere = cullSphere`、`ownError = -1`。
- 簇 parentSphere/parentError：`groupId == rootGroupId` 时 `parentSphere = cullSphere`、`parentError = 1e30`；否则取所属组组球/组误差。
- 精确字段（无量化）：`vertCount`、`triCount`、`groupId`、`childGroupId`、`lod`（= 所属组 lod）、`conePacked`（4 字节原样）、`clusterDataOff`（页内重置的 `offDelta` 累加）、`pageId`（页簇范围）、`childPageId`（子组所在页，叶簇 0xffff）；组目录 `pageId/parentGroupOffset/parentGroupCount/lodLevel` 与依赖表。
- **容差（实测 `citadel_128` 全 3,520 簇满足，测试断言）**：组球中心 ≤ `ext/65535/2 + 1e-3`；组球半径/误差相对误差 ≤ `0.2%`（`uf16`）；cullSphere 中心 ≤ `sc·0.5/127 + ext/65535 + 1e-4`（测试按簇 `sc` 逐簇断言）；cullSphere 半径不缩小（shortfall ≤ 1e-4），向上超出 ≤ `√3/2/127·sc + 1/255·sc + 浮点余量`。叶簇 `ownError == -1`、根簇 `parentError > 1e29`。**页解码载荷与拓扑（顶点/索引/法线/腔体/包围盒/簇内偏移）与 `.vgm` 完全 bit-exact。**

#### codec 2：RAW `.vgm` 元数据前缀

payload = 源 `.vgm` 字节 `[0, header.pageDataOffset)`（128 B FileHeader + 80 B/簇簇表 + 32 B/页页表 + 16 B/组目录 + 4 B/父组依赖 + 对齐填充，无页数据）。解码器按 `.vgm` v3 布局逐字段还原（与 `parseVgm` 同构）；页目录语义字段与 VGC1 PageDir 必须一致。用于 VMT3 无法表示的资产（如 `cube.vgm`），**簇表/组表/页语义无损**；页压缩仍走 VGS1（若存在非根页）。

### 3.5 PageDir（32 B × P，按逻辑 pageId 0..P-1）

| 偏移 | 大小 | 类型 | 字段 | 说明 |
|---:|---:|---|---|---|
| 0 | 8 | u64 | `byteOffset` | 绝对文件偏移：根页 → RootData 中 VMZ8 blob 起点；非根页 → slice 内 VGS1 记录起点 |
| 8 | 4 | u32 | `compressedBytes` | 根页 = VMZ8 wire 字节；非根页 = VGS1 记录字节 |
| 12 | 4 | u32 | `decodedByteSize` | 解码后 GPU 页载荷字节（4 B 对齐，≤ `maxPageBytes`） |
| 16 | 4 | u32 | `clusterStart` | 首簇全局索引（页按簇连续，累加等于 N） |
| 20 | 4 | u32 | `clusterCount` | 页簇数 |
| 24 | 2 | u16 | `lodLevel` | 页 LOD（根页可为 0） |
| 26 | 2 | u16 | `pageFlags` | VMZ8 页头 flags 低 16 位（bit0 hasUVs / bit1 pos15 / bit4 VMZ8；与 Header flags 一致） |
| 28 | 4 | u32 | `crc32` | 存储字节 CRC32（根页 VMZ8 blob；非根页 VGS1 记录） |

### 3.6 SliceDir（32 B × S）+ PhysOrder

SliceDir（物理顺序，s = 0..S-1）：

| 偏移 | 大小 | 类型 | 字段 | 说明 |
|---:|---:|---|---|---|
| 0 | 8 | u64 | `byteOffset` | slice 绝对文件偏移（64 B 对齐） |
| 8 | 4 | u32 | `byteLength` | 32 + 载荷字节（不含对齐填充） |
| 12 | 4 | u32 | `firstPhysRank` | 本 slice 首物理 rank（= s × pagesPerSlice） |
| 16 | 2 | u16 | `pageCount` | 本 slice 页数（= min(pagesPerSlice, nonRoot - firstPhysRank)） |
| 18 | 2 | u16 | `lodLevel` | 首页 LOD（信息性；物理序按 LOD 降序分组） |
| 20 | 4 | u32 | `crc32` | 整个 slice（32 B 头 + 载荷）CRC32 |
| 24 | 8 | — | reserved | 写 0，解码器忽略 |

PhysOrder（u32 × nonRoot）：`physOrder[rank] = logical pageId`（值域 `[R, P)`，互不重复、全覆盖）；`pidToPhysRank[pageId]` 由解码器线性构建（根页为 -1）。物理 rank 顺序 = `(lodLevel 降序, 3D-Hilbert(簇 cullSphere 质心, bits=8) 升序, pageId 升序)`（与 M1 `pack-static-min` 一致，保证空间局部性便于 Range 合并与 LOD 粗页靠前）。

### 3.7 RootData 与 Slice 结构

- **RootData**：`rootPageCount` 个根页的原始 VMZ8 blob 按 pageId 顺序连续拼接（无填充）；`PageDir[p].byteOffset` 指向各自起点；RootData 段 CRC 保护全段，根页解码时再校验单页 CRC。
- **Slice**（每个 64 B 对齐起）：
  - SliceHeader（32 B）：

    | 偏移 | 大小 | 类型 | 字段 | 说明 |
    |---:|---:|---|---|---|
    | 0 | 4 | u32 | `magic` | `0x314c5356`（ASCII `VSL1`） |
    | 4 | 2 | u16 | `version` | `1` |
    | 6 | 2 | u16 | `headerBytes` | `32` |
    | 8 | 4 | u32 | `sliceIndex` | 与 SliceDir 索引一致 |
    | 12 | 4 | u32 | `firstPhysRank` | 与 SliceDir 一致 |
    | 16 | 2 | u16 | `pageCount` | 与 SliceDir 一致 |
    | 18 | 2 | u16 | `reserved` | 0 |
    | 20 | 4 | u32 | `payloadBytes` | `byteLength - 32` |
    | 24 | 4 | u32 | `payloadCrc32` | 载荷字节 CRC32 |
    | 28 | 4 | u32 | `reserved` | 0 |

  - Payload：按物理 rank 顺序紧密排列的 `pageCount` 条完整 VGS1 页记录（无页间填充）；`PageDir` 的 `byteOffset/compressedBytes` 给出每条记录绝对位置；记录总长必须恰等于 `payloadBytes`。slice 之间允许 64 B 对齐填充（写 0），SliceDir 的 `byteLength` 不含尾部填充。

### 3.8 VGS1 页记录格式（`pageRecordFormat = 1`）

```text
cbIdx                 u8（静态码本索引，0 <= cbIdx < numCodebooks）
lens[0..19]           20 × uvarint（各 chunk 原始字节长度；chunk0=簇头，chunk1=Edgebreaker 符号，
                      chunk2..18=17 条预测流，chunk19=rawBits）
r4PayLen              uvarint（rANS4 载荷字节）
r1PayLen              uvarint（Order-1 rANS 载荷字节）
[r4 state 4×u32 LE][r4 载荷 r4PayLen B]     仅当 sum(lens[k], k∈{0,2..18}) > 0
[r1 state u32 LE][r1 载荷 r1PayLen B]        仅当 lens[1] > 0
rawBits               lens[19] 字节原样（chunk19）
```

常量：`RANS4_BITS=11, RANS4_M=2048, RANS4_L=1<<20`；`RANS1_BITS=8, RANS1_M=256, RANS1_L=1<<20, RANS1_ALPHA=6`。编码（反向、4 路交错 `gIdx & 3`）与解码（正向）对称；解码必须验证：

- `cbIdx` 合法、20 个 lens 与载荷不越记录边界、原始流总长 ≤ `min(16 MiB, max(64 KiB, recordLen×64))`（防伪造长度 OOM）；
- rANS4 4 个 lane 终态均回到 `RANS4_L` 且恰好消费 `r4PayLen`；Order-1 终态回到 `RANS1_L` 且恰好消费 `r1PayLen`；
- `rawBits` 长度恰等于记录剩余字节；
- chunk0 字节数 == `clusterCount×2`（pageDir）；重建 VMZ8 头（magic/decodedByteSize/clusterCount/pageFlags/streamLens[18]=chunk19 长度）后调用现有 `decodeVmz8SinglePage`，解码字节数必须 == `decodedByteSize`。

`rawBits`（chunk19）为原样透传，记录级解码器不校验其内容，完整性由 PageDir 页 CRC 与 slice CRC 守护。

---

## 4. 分片与流式契约（与 #1059 对齐）

### 4.1 分片/页边界

- **页边界不变**：与 `.vgm` v3/VMZ8 完全一致（逻辑 pageId 0..P-1；根页 0..R-1 常驻；每页 GPU 解码载荷 ≤ `maxPageBytes=16384`，4 B 对齐）。解码后布局与 #1055 `page-pool` 完全相同（页面大小/簇归属/`decodedByteSize` 不变），运行时 GPU 页池与解包逻辑无需改。
- **slice 边界**：每 `pagesPerSlice`（默认 4）个**物理连续**页组成一个 slice（独立 32 B 头 + 载荷，64 B 对齐）；`sliceCount = ceil((P-R)/pagesPerSlice)`。记录条数/字节由 PageDir 与 SliceDir 唯一确定。与 VM 原型「~4 页/VMS1 slice」同粒度；实测 `citadel_1024` 2,927 个 slice、平均 ~20.4 KB/slice。
- **物理顺序**：`(LOD 降序, 3D-Hilbert 质心升序, pageId)`；同一 LOD 相邻空间页在文件中相邻，便于相机视锥对应的 Range 合并；粗 LOD 页位于文件靠前位置（引导/远景更快命中）。
- **随机访问**：给定 `pageId` → `pidToPhysRank[pageId]` → `sliceIndex = rank / pagesPerSlice` → SliceDir → 按需取该 slice 字节段；给定 `sliceIndex` → 取 `sliceEntries[sliceIndex].byteOffset..+byteLength` 的 Range 即得到该 slice 全部页的完整自描述记录（不依赖其它 slice）。码本与元数据在文件前部索引区，一次取回即可服务所有 slice。

### 4.2 与 #1059 的引导/Range/页缓存/URL 契约

1. **引导阶段（bootstrap）**：建议客户端按 Header 偏移读取（可合并为一个前缀 Range；索引区在文件前部连续布局）：
   - `[0, 256)` Header；
   - 码本段（`citadel_1024` 27,414 B）、元数据段（3,620,922 B）、PageDir（374,656 B）、SliceDir（93,664 B）、PhysOrder（46,828 B）、RootData（14,893 B）。
   - 引导区合计 4.18 MB（`citadel_1024`；其中元数据 3.60 MB 为簇/组/页表，供 DAG 驻留/CPU 参考/选层与静态基线使用）；根页可直接解码（`decodeVgcRootPage`）。若 #1059 需要更小首包，可只取 Header + 索引（~0.58 MB，不含元数据）先规划 Range，再取元数据/根页；`parseVgc` 要求完整索引+元数据缓冲（当前 API 口径）。
2. **按需页/slice 拉取**：`bytes = sliceEntry.byteOffset - (sliceEntry.byteOffset + sliceEntry.byteLength - 1)`（HTTP `Range: bytes=start-end`，期望 `206 Partial Content` + `Content-Range`；服务端需 `Accept-Ranges: bytes`，静态托管/CDN/Vite dev 支持差异由 #1059 验证并记录；不支持 Range 时回退整包加载或 `.vgm`）。
3. **Range 独立解码 API**（不依赖整包缓冲）：
   - `parseVgcCodebooks(vgc)` 一次构建静态码本 LUT；
   - `decodeVgcSliceRange(vgc, sliceIndex, sliceBytes, cbSet?)`：输入该 slice 的 Range 字节（长度 == `sliceEntry.byteLength`），校验 `VSL1` 头/slice 整体 CRC/载荷 CRC/页记录 CRC，返回物理顺序 `{ pageId, payload }[]`；每页 payload 与 `.vgm` 解码 bit-exact；
   - `decodeVgcRootPage(vgc, rootDataBytes, pageId)`：仅用 RootData 段字节解根页；
   - `decodeVgcPage(vgc, buffer, pageId, cbSet?)`：整包缓冲便捷单页入口（校验 slice + 页 CRC）；
   - `parseVgc(buffer)`：只读索引/元数据并校验索引段 CRC（**不读 slice 载荷**）；非法/截断/损坏在引导阶段即失败，不崩溃/不越界。
4. **页缓存/URL 契约（给 #1059）**：
   - 缓存 key 建议：资产 id + 内容 sha256/版本 + `sliceIndex`（或等价 `byteOffset-byteLength` 字节段）；确定性 URL 可用 `?r=start-end`（与 VM 原型一致）映射到 slice 字节段；同一资产内容不变时 slice 字节段确定可复现（编码器确定性：相同输入 + 相同 `pagesPerSlice` 输出逐字节一致，测试断言）。
   - 逻辑页缓存可存 `pageId → payload`（16 KB 槽）或 `sliceIndex → 多页`；`physOrder`/`pidToPhysRank` 在内存中映射，无需额外请求。
   - 错误/重试：`decodeVgcSliceRange` 对截断/CRC 不匹配/头不一致抛带 `VGC1` 前缀的 Error；请求层可重试同一 Range，或降级为整包加载/`.vgm` 回退；校验失败不得写入页缓存。
   - 单资产文件自包含（无 WMT1 多资产/外部 codebook 依赖）；多资产世界包与 `WMT2`/整站打包属 Phase B，后续可把多个 VGC1 资产索引化打包而不改单资产页/slice 契约。
5. **对齐与解压/上传带宽**：64 B 对齐各段与 slice 起点（满足 GPU/拷贝常见对齐与 HTTP Range 块边界）；页解码载荷仍按 #1055 的 `maxPageBytes=16384` 槽 stride 上传（`decodedByteSize` 4 B 对齐），压缩只发生在磁盘/wire 层；不改变 GPU 页池布局；页记录不跨 slice 交错。
6. **#1059 Phase A 落地说明（v1.0 格式契约不变，仅新增兼容引导 API 与消费端）**：
   - `vgc-format.ts` 新增 `parseVgcBootstrapHeader(headerBytes, fileBytes)` / `getVgcBootstrapEnd(header)` / `parseVgcStreaming(prefixBytes, fileBytes)`：引导阶段只要求连续前缀 `[0, rootDataOffset+rootDataBytes)`（Header+码本+元数据+PageDir/SliceDir/PhysOrder+RootData），以 HTTP `Content-Range` total 校验文件总长度、索引段 CRC 全验；**slice 区域（`VSL1` 头/整体 CRC/载荷 CRC/页记录 CRC）仍由 `decodeVgcSliceRange` 的 `verifySliceBytes` 在按需取回该 slice 时逐项校验**，不静默跳过；`parseVgc(buffer)` 行为与校验范围保持完全不变。
   - 客户端实现见 `packages/virtual-mesh/src/streaming/{range-source,slice-source,streaming-loader,worker-decode-pool,streaming-controller}.ts`；Range 服务端支持（Vite dev/preview 中间件 + `tools/vgm-offline/range-server.mjs`）与可重复验收见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md)；`?r=start-end` 查询参数与 `Range: bytes=` 两种模式均被本地服务端支持并有测试覆盖。

---

## 5. 压缩对象、解压布局与随机访问汇总

| 数据 | 原型 `.vgm` v3 | VGC1 处理 | 解压/还原布局 | `citadel_1024` 实测 |
|---|---|---|---|---:|
| 文件头/簇表/页表/组表/依赖 | 19,132,624 B（原始前缀） | 优先 VMT3（量化簇球/误差 + 转置/差分/varint）；失败回退 RAW 无损前缀 | 还原 `VgmParsed`（与 `parseVgm` 同结构 typed arrays；`pages[].byteOffset/byteSize` 指向 VGC 存储记录） | 3,620,922 B（18.9% of 前缀），VMT3 |
| 根页（常驻） | 14,893 B | 不压缩，原样存 RootData + 页/slice CRC | 原始 VMZ8 blob → `decodeVmz8SinglePage` | 14,893 B |
| 非根 VMZ8 页 | 135,043,853 B wire / 151.1 MiB decoded | 3D-Hilbert 物理重排 → 逐页 VGS1（静态码本 4 路 rANS4 + Order-1 rANS + rawBits） | VGS1 解码 20 条流 → 重组 VMZ8 wire → `decodeVmz8SinglePage` → 与 `.vgm` 逐字节相同的 16 KB GPU 页载荷 | 59,628,731 B（44.16% of 非根 wire）；与 M1 VGS1 字节数一致 |
| 索引/校验/对齐 | `.vgm` 页表在元数据内 | PageDir + SliceDir + PhysOrder + 码本 + slice 头 + 填充 | 随机访问/流式索引；`parseVgc` 校验 | 27,414 + 374,656 + 93,664 + 46,828 + 93,664 + 92,820 = 729,046 B |
| **总计** | **154,191,370 B（147.05 MiB）** | **VGC1 单文件** | **5.09 B/源三角形（约 2.41× 压缩）** | **63,993,848 B（61.03 MiB，41.50%）** |

**相对 M1 VMS1+VGS1（gzip 元数据）的诚实对比**：M1 `pack-static-min` 对同一 `.vgm` 产出 VGS1 59,628,731 B + VMS1+gzip 2,470,388 B = 62,099,119 B（40.3%，主载荷 4.94 B/源三角）。VGC1 63,993,848 B（41.50%）多 **1,894,729 B（+3.05% / +1.2 个百分点）**，换来：单文件自包含分片/页随机访问、64 B 对齐、索引/页/slice CRC32、版本/flags/metadataCodec 字段、根页/索引前置的流式引导、不依赖 gzip 同步解压。元数据当前为 VMT3 原样存储（3.62 MB）；若后续用 Order-1 rANS 压缩元数据（deflate 参考约 2.39 MB，理论可省 ~1.2 MB），总包可降到 ~62.8 MB（40.7%），该优化留 Phase B/后续（需新增 metadata codec，不破 v1 格式）。

---

## 6. 错误处理、版本与兼容策略

### 6.1 错误处理规则（全部抛带 `VGC1`/`VGS1` 前缀的 Error，不静默返回部分/坏数据）

| 类别 | 判据/行为 |
|---|---|
| 输入过短/非 VGC1 | 缓冲 < 256 B 或 magic ≠ `VGC1` → 明确错误（任意截断到 0..len-1 均被拒绝） |
| 版本/标志 | `majorVersion != 1` 拒绝；`minorVersion > 0` 拒绝（提示需更新解码器）；未知 `flags` 位拒绝；`flags` 缺 VMZ8(bit4) 拒绝；`pageRecordFormat != 1` / `metadataCodec ∉ {1,2}` 拒绝 |
| Header 完整性 | `headerCrc32` 不匹配、`fileBytes != 实际长度`、`headerBytes != 256`、`alignment != 64` 拒绝 |
| 段布局 | 段偏移未 64 B 对齐、越界、与上一段重叠/逆序、`sliceCount`/`physOrderBytes`/`codebookBlobBytes` 与计数不一致、`rootPageCount` 非法、`pagesPerSlice` 非法 拒绝 |
| 索引/元数据 CRC | codebook/metadata/pageDir/sliceDir/physOrder/rootData 段 CRC 在 `parseVgc` 阶段即校验；任一字节损坏拒绝 |
| 目录不变量 | PhysOrder 值域/唯一性/覆盖；PageDir clusterStart 连续、clusterCount 合计 = N、`decodedByteSize` 4 B 对齐且 ≤ `maxPageBytes`、pageFlags 与 Header flags 一致、根页偏移连续且 VMZ8 magic 存在；SliceDir 索引/物理 rank/页数/长度一致、slice 头 `VSL1`/字段/记录覆盖与 PageDir/PhysOrder 对齐；VMT3 magic/`rootTotalBytes == rootDataBytes`/varint 越界/组依赖和/chReal 计数/尾随字节；RAW prefix 表越界/页语义不一致。任一失败拒绝 |
| 载荷完整性（惰性） | `parseVgc` 不读 slice 载荷（流式引导要求）；解码 slice/页时校验 `VSL1` 头字段、slice 整体 CRC、载荷 CRC、每页记录 CRC；损坏/截断/头篡改均抛错 |
| VGS1 记录 | 截断/越界/cbIdx 越界/码本频次和或频次越界/记录多余字节/uvarint 过长/原始流总长异常/rANS4 或 rANS1 终态不匹配/rawBits 长度不匹配 → 拒错 |
| 解码一致性 | 重组 VMZ8 簇头长度 != `clusterCount×2`、解码字节 != `decodedByteSize`、页未被任何 slice 覆盖 → 拒错 |

### 6.2 版本与兼容策略

- **v1.x**：`majorVersion=1` 内 `minorVersion` 仅做「向后兼容的新增」（使用 Header 保留区/新 flags 位/新 metadataCodec 或 pageRecordFormat 枚举）。当前解码器精确支持 `1.0`；遇到更高 minor 或未知必需位/枚举**明确拒绝**（不误解析），新解码器向后读旧文件。
- **破坏性布局变更**：递增 major（如 VGC2），保留旧解码器/`.vgm` 路径；不原地改变 v1 字段语义。
- **回退路径**：`.vgm` v3（`parseVgm` + `decodeAllVmz8Pages`）完整保留；`loadVirtualMeshAsset` 按 magic 自动选择；#1059 流式不可用/资产不存在/Range 不支持时回退整包 `.vgm` 或传统网格（#1064 文档说明）。VGC1 编码器不修改源 `.vgm`。
- **确定性**：同一 `.vgm` + 同一 `pagesPerSlice` 输出逐字节确定（无时间戳/随机数；3D-Hilbert 排序含 pageId 兜底），离线可按 sha256 复验。

---

## 7. 实现与使用

### 7.1 离线编码器 / 校验器（`tools/vgm-offline/`）

- `vgc-codec.mjs`（feng3d 原创 MIT）：`encodeVgc1(input, { pagesPerSlice=4, verify=false })` → `{ buffer, stats }`；`verifyVgc1Structure(buffer)`；`crc32`；`parseVgsCodebooks` / `decodeVgs1RecordForVerify`（离线自检）。元数据调用既有 `vgm-meta.mjs`（VMT3）；VGS1 页编码/码本训练为原创实现（静态码本 K=1..5 + 2 轮 EM 细化 + 3D-Hilbert 重排 + 4 路 rANS4/Order-1 rANS）。
- `pack-vgc1.mjs` CLI：

```sh
# 生成 .vgc + 确定性 manifest（大小/sha256/分项/比例）+ 可选 --stats（含编码耗时/内存）
node tools/vgm-offline/pack-vgc1.mjs \
  --vgm tools/vgm-offline/out/citadel_128.vgm --id citadel_128 \
  --out tools/vgm-offline/out/citadel_128.vgc --pages-per-slice 4 \
  --verify --manifest tools/vgm-offline/out/citadel_128.manifest.json \
  --stats tools/vgm-offline/out/citadel_128.stats.json

# 独立结构/CRC/逐页解码回环校验（--vgm 时逐页比对重组 VMZ8 与源页字节）
node tools/vgm-offline/verify-vgc.mjs tools/vgm-offline/out/citadel_128.vgc \
  --vgm tools/vgm-offline/out/citadel_128.vgm --decode
```

- 大资产不入库：`citadel_512`/`citadel_1024` 按 [virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md) §5 生成到 `tools/vgm-offline/out/`（已 `.gitignore`）；`citadel_128.vgm` 为仓库已跟踪的小资产（2.36 MiB）。

### 7.2 运行时解码器（`packages/virtual-mesh`）

新增文件（均为 feng3d 原创 MIT，未复制 VM 运行时源码）：

| 文件 | 职责 |
|---|---|
| `src/format/vgc-format.ts` | VGC1 常量/Header/PageDir/SliceDir/PhysOrder 解析与校验、CRC32、VMT3/RAW 元数据还原为 `VgmParsed`、`parseVgc(buffer)` |
| `src/format/vgs1-decoder.ts` | 静态码本解析 `parseVgs1Codebooks` + VGS1 页记录解码 `decodeVgs1PageRecord`（严格边界/终态校验） |
| `src/format/vgc-decode.ts` | `parseVgcCodebooks`、`decodeVgcRootPage`、`decodeVgcSliceRange`、`decodeVgcPage`、`decodeVgcSlice`、`decodeAllVgcPages` |
| `src/logic/VirtualMeshRuntime.ts` | `loadVirtualMeshAsset` 按 magic 嗅探 `VGC1` 并走同一 parse/decode/unpack/baseline 管线（既有 `.vgm` 分支不变） |

```ts
import {
  parseVgc, parseVgcCodebooks, decodeAllVgcPages,
  decodeVgcSliceRange, decodeVgcRootPage, loadVirtualMeshAsset,
} from '@feng3d/virtual-mesh';

// 整包（Node/浏览器同一套 TS 解码；loadVirtualMeshAsset 自动嗅探 .vgc）
const loaded = await loadVirtualMeshAsset('/virtual-mesh/citadel_128.vgc');

// 流式按需（#1059）：引导索引+码本，随后按 slice Range 字节独立解码
const vgc = parseVgc(vgcBuffer);
const codebooks = parseVgcCodebooks(vgc);
const rootPayload = decodeVgcRootPage(vgc, rootDataBytes, 0);
const slice = vgc.sliceEntries[s];
const sliceBytes = await fetchRange(vgc.fileBytes, slice.byteOffset, slice.byteOffset + slice.byteLength - 1);
const pages = decodeVgcSliceRange(vgc, s, sliceBytes, codebooks); // [{ pageId, payload }]
```

所有新增 API 从 `packages/virtual-mesh/src/index.ts` 导出；原有 `.vgm` API（`parseVgm`/`decodeAllVmz8Pages`）与测试保持兼容。

---

## 8. 量化结果（2026-12-17，Node 22 / CPU）

**环境**：Windows_NT 10.0.19045（Windows 10 19045）· Intel Core i7-10700F @ 2.90 GHz（8 核 16 线程）· 48 GB RAM（49,066 MB）· Node v22.24.0（x64）。**口径**：Node/CPU（无浏览器/GPU；浏览器/Worker 解码基准留 #1059/#1063）；每个资产单独 vitest 进程 + `--expose-gc`，解析/解码各 warmup 1 次、采样 3 次取中位数，每次计时迭代前主动 GC；`.vgc` 解码含索引/页/slice CRC32 校验与 VMZ8 blob 重组；`.vgm` 基线为其现有 `parseVgm` + `decodeAllVmz8Pages`；吞吐 = 解码后 GPU 页载荷字节 / 解码耗时（10^6 B/s）；内存：编码器为子进程 `resourceUsage.maxRSS`，解码器为独立进程 `process.resourceUsage().maxRSS`（含 vitest 自身/输入缓冲/几何与基线，故为上限参考）+ 确定性字节数。共享主机负载会明显影响耗时（同命令在主机 90% 负载时曾出现 1024 `.vgc` 解码 8.8–9.3 s、`.vgm` 4.2 s；下表为负载 ~11% 时采集，**建议 CI/后续在独占机复测**）。原始数据：[1060-codec-bench.json](./benchmarks/1060-codec-bench.json)、[1060-codec-bench.csv](./benchmarks/1060-codec-bench.csv)、[1060-codec-bench.svg](./benchmarks/1060-codec-bench.svg)。

![VGC1 codec benchmark](./benchmarks/1060-codec-bench.svg)

### 8.1 压缩率与分项（相对原型 `.vgm` v3）

| 资产 | 源三角 / 簇 / 页（根+非根） | `.vgm` B | VGC1 B | 压缩率（vs `.vgm`） | 压缩比 | B/源三角 | 页记录（VGS1）B | 元数据（VMT3）B | 索引/码本/slice头/根页/填充 B | slice 数（4 页/slice） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `citadel_128` | 196,608 / 3,520 / 200 (1+199) | 2,470,327 | 1,265,377 | **51.22%** | 1.95× | 6.436 | 1,165,372 | 56,295 (18.9% 前缀) | 25,336+6,400+1,600+796+6,076+1,600+1,646 = 43,454 | 50 |
| `citadel_512` | 3,145,728 / 56,572 / 2,978 (1+2,977) | 38,639,096 | 17,424,675 | **45.10%** | 2.22× | 5.539 | 16,307,144 | 904,190 (18.9% 前缀) | 27,283+95,296+23,840+11,908+8,193+23,840+22,725 = 213,085 | 745 |
| `citadel_1024` | 12,582,912 / 226,443 / 11,708 (1+11,707) | 154,191,370 | 63,993,848 | **41.50%** | 2.41× | 5.086 | 59,628,731 | 3,620,922 (18.9% 前缀) | 27,414+374,656+93,664+46,828+14,893+93,664+92,820 = 743,939 | 2,927 |

- `citadel_1024` 明细：Header 256 + 码本 27,414 + 元数据 3,620,922 + PageDir 374,656 + SliceDir 93,664 + PhysOrder 46,828 + RootData 14,893 + slice 头 93,664 + 页记录 59,628,731 + 对齐填充 92,820 = 63,993,848 B。
- 元数据 quant：原始前缀 19,132,624 B → 3,620,922 B（18.9%）；非根页 135,043,853 B wire → 59,628,731 B（44.16%）；总包 41.50%，相对 M1 主载荷 VGS1 59.63 MB 增加 4.37 MB（元数据 3.62+目录/校验/对齐 0.73）以换取单文件自包含/分片/校验/随机访问。
- 与 M1 `pack-static-min` 输出一致：`citadel_128` 1,165,372 B、`citadel_512` 16,307,144 B、`citadel_1024` 59,628,731 B 的 VGS1 字节数完全一致；`.vgc` 的 sha256：`citadel_128` `1841d6c9…`、`citadel_512` `94fff868…`、`citadel_1024` `7a577190…`（完整值见 JSON；重复编码逐字节一致）。

### 8.2 离线编码耗时与内存（`pack-vgc1.mjs`，无 `--verify`）

| 资产 | 总耗时 ms | parse | metadata | 码本训练 | 页编码 | 容器组装 | 编码器 maxRSS | 编码吞吐（源 MiB/s） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `citadel_128` | 136.1 | 0.6 | 7.2 | 70.4 | 40.7 | 13.8 | 51.1 MiB | 17.4 |
| `citadel_512` | 1,277.1 | 3.6 | 29.5 | 574.1 | 530.5 | 116.2 | 180.1 MiB | 28.9 |
| `citadel_1024` | 5,007.2 | 8.9 | 65.3 | 2,316.5 | 2,105.6 | 445.7 | 486.5 MiB | 29.4 |

- 编码器 CLI 加 `--verify` 时额外逐页跑离线 JS VGS1 解码并重组 VMZ8 与源页逐字节比对（全页 bit-exact；`citadel_1024` 11,707/11,707 通过，完整校验约额外数秒，`verifyMs` 单列在 stats）。
- 确定性：同输入 + 同 `pagesPerSlice` 输出字节/sha256 一致（测试 `vgc-codec.spec.ts` 断言）。

### 8.3 运行时解析/解码耗时、吞吐与内存

| 资产 | `.vgm` parse ms | `.vgc` parse ms | 码本构建 ms | `.vgm` 解码 ms | `.vgc` 解码 ms | `.vgc`/`.vgm` 耗时比 | `.vgm` 吞吐（解码载荷 MB/s） | `.vgc` 吞吐（解码载荷 MB/s） | `.vgc` 吞吐（压缩输入 MB/s） | ms/页（`.vgc` / `.vgm`） | 逐页 bit-exact |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `citadel_128` | 2.3 | 4.7 | 3.9 | 68.4 | 88.3 | 1.291 | 40.23 | 31.15 | 14.33 | 0.442 / 0.342 | 200/200 |
| `citadel_512` | 3.7 | 21.5 | 4.4 | 1,042.5 | 1,362.4 | 1.307 | 39.49 | 30.21 | 12.79 | 0.458 / 0.350 | 2,978/2,978 |
| `citadel_1024` | 20.4 | 92.9 | 3.9 | 4,118.7 | 5,412.3 | 1.314 | 38.47 | 29.27 | 11.82 | 0.462 / 0.352 | 11,708/11,708 |

- `.vgc` 解码开销约 +29–31%：VGS1 熵解码（rANS4 + Order-1）+ 重组 VMZ8 blob 拷贝 + slice/页 CRC 校验（`.vgm` 基线不做这些）；输出 GPU 页载荷与 `.vgm` 路径**逐字节一致**。优化方向（Phase B/后续）：直接以 VGS1 流调用 `decodeVmz8FromVgsStreamsInto` 免重组（注：实测该现有入口对 `!isPos15` 使用 `1/65535` 缩放，而 `.vgm` 的 `decodeVmz8SinglePage` 用 `1/16383`，为保持 bit-exact 当前统一走重组 + `decodeVmz8SinglePage`；若后续修复/对齐可再评估）；减少重复 CRC 校验与复用 scratch。
- **单 slice 独立 Range 解码**（抽 12 个均匀分布 slice，输入独立字节段，JIT 预热后）：`citadel_128` 中位 4.05 ms/slice（47 页/12 slice，平均 1.03 ms/页）；`citadel_512` 3.13 ms/slice（45 页，0.83 ms/页）；`citadel_1024` 4.12 ms/slice（47 页，1.05 ms/页）；压缩吞吐 5.1–6.7 MB/s（含每 slice 头/CRC 校验与重建 VMZ8；小样本，仅作 #1059 分片延迟量级参考）。
- **运行时加载（`loadVirtualMeshAsset` 嗅探 VGC1，含 parse+decode+unpack+baseline+hash）**：

| 资产 | wall ms | parse | decode | unpack | baseline | hash | 几何缓冲（MiB） | 静态基线（MiB） | 顶点 / 三角形（DAG） | 独立进程 maxRSS（含 vitest/缓冲，MiB） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| `citadel_128` | 148.1 | 2.7 | 92.3 | 33.8 | 10.1 | 7.8 | 7.8 | 7.2 | 275,428 / 392,182 | 162.4 |
| `citadel_512` | 1,814.4 | 12.9 | 1,364.4 | 309.7 | 86.6 | 37.6 | 125.3 | 115.4 | 4,455,149 / 6,284,216 | 648.7 |
| `citadel_1024` | 7,142.5 | 48.8 | 5,458.4 | 1,193.8 | 312.1 | 123.4 | 502.1 | 462.3 | 17,871,347 / 25,139,295 | 2,140.5 |

  - `citadel_1024` 解码载荷 151.1 MiB、运行时几何缓冲 502.1 MiB、静态基线 462.3 MiB；`mismatchCount=0`，`baselineTriangleCount == sourceTriangleCount == 12,582,912`，`totalDecodedBytes` 与 `.vgm` 路径一致。独立进程 maxRSS 2,140.5 MiB 为上限参考（该基准进程同时保留 `.vgm`/`.vgc` 解码载荷与运行时几何/基线；M1 `citadel_1024` 运行时几何 502.96 MiB 量级不变）。
  - 与 M1 加载对照（同资产、Node 口径）：M1 浏览器 headless `.vgm` 冷加载 decode 4,420 ms / 整链路 ~6.85 s；本次 Node 解析/解码 5.46 s + unpack 1.19 s + baseline 0.31 s ≈ 7.0 s，量级一致（`.vgc` 净增解码约 1.25 s，换来包体 147 MiB → 61 MiB / 按需 Range 能力；#1059 的 Worker/页池将改变加载口径）。

### 8.4 复现命令

```sh
# 0) 安装依赖（Node 22；本机 npmmirror）
npm ci --ignore-scripts --registry=https://registry.npmmirror.com --replace-registry-host=always

# 1) 小资产（仓库内已跟踪 citadel_128.vgm）全流程
npx vitest run packages/virtual-mesh
node tools/vgm-offline/pack-vgc1.mjs \
  --vgm packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm --id citadel_128 \
  --out tools/vgm-offline/out/citadel_128.vgc --pages-per-slice 4 --verify \
  --manifest tools/vgm-offline/out/citadel_128.manifest.json --stats tools/vgm-offline/out/citadel_128.stats.json
node tools/vgm-offline/verify-vgc.mjs tools/vgm-offline/out/citadel_128.vgc \
  --vgm packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm --decode

# 2) 大资产（不入库；按 offline-pipeline 文档生成/放置到 tools/vgm-offline/out/）
#    citadel_512.vgm sha256 96b1792e…（36.85 MiB）；citadel_1024.vgm sha256 a3c73822…（147.05 MiB）
node tools/vgm-offline/pack-vgc1.mjs --vgm tools/vgm-offline/out/citadel_1024.vgm --id citadel_1024 \
  --out tools/vgm-offline/out/citadel_1024.vgc --pages-per-slice 4 --verify \
  --manifest tools/vgm-offline/out/citadel_1024.manifest.json --stats tools/vgm-offline/out/citadel_1024.stats.json
node tools/vgm-offline/verify-vgc.mjs tools/vgm-offline/out/citadel_1024.vgc \
  --vgm tools/vgm-offline/out/citadel_1024.vgm --decode

# 3) 量化基准（编码 + 运行时解码/加载 + 压缩率/耗时/吞吐/内存 → JSON/CSV/SVG）
node scripts/bench-virtual-mesh-codec.mjs \
  --asset citadel_128=packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm \
  --asset citadel_512=tools/vgm-offline/out/citadel_512.vgm \
  --asset citadel_1024=tools/vgm-offline/out/citadel_1024.vgm \
  --out docs/benchmarks/1060-codec-bench.json --iterations 3
# 说明：脚本对每个资产单独跑一次 vitest 采集运行时解码/加载（~1–2 分钟）；需先 npm ci。
# 大资产生成命令（WSL2 Ubuntu + g++13）见 docs/virtual-mesh-offline-pipeline.md §5：
#   bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm
```

---

## 9. 验收标准（#1060）闭合表

| AC（issue #1060） | 交付与证据 | 状态 |
|---|---|---|
| 给出格式规范文档 | 本文件 §3–§6（VGC1 头/段/页/slice/VGS1 记录/元数据 codec/对齐/校验/版本/错误/分片契约）；`docs/README.md` 与 `packages/virtual-mesh/README.md` 索引 | ✅ |
| 离线编码器/解码器 | `tools/vgm-offline/vgc-codec.mjs`、`pack-vgc1.mjs`、`verify-vgc.mjs`；`packages/virtual-mesh/src/format/{vgc-format,vgs1-decoder,vgc-decode}.ts`；`loadVirtualMeshAsset` 自动接入 `.vgc`；离线全页与运行时全页 bit-exact 回环（§8.3） | ✅ |
| 压缩率与解码耗时量化对比（相对原型格式） | §8.1–§8.3 表 + [benchmarks/1060-codec-bench.json](./benchmarks/1060-codec-bench.json)/`.csv`/`.svg` + 脚本 `scripts/bench-virtual-mesh-codec.mjs`；记录环境/方法/口径/共享主机波动；确定性 sha256 | ✅ |
| 单元测试/不变量测试（与「工程化」#1065 衔接） | `packages/virtual-mesh/test/vgc-codec.spec.ts` 13 项（cube RAW 无损往返、citadel_128 VMT3 语义/量化容差、全页 bit-exact、几何缓冲、运行时加载、pagesPerSlice=1/3/4/200 分片与 Range 独立解码、确定性、截断/CRC/损坏/非法输入）；**#1065 Phase B 新增 `vgcEdge.spec.ts` 14 项**（small_16 VMT3 往返/确定性/分片/解码 API；头/容器/页/slice 结构错误；RAW/VMT3 元数据损坏与截断；VGS1 合成码本与记录边界；`pack-vgc1.mjs`/`verify-vgc.mjs` CLI 成功/损坏/用法/缺失）；原有 15 项测试未改动；基准 spec 默认 skip。与 #1065 分工：Phase A 交付格式契约与主往返，Phase B 补边界/CLI/损坏分支，更大规模 fuzz/10M+ 边缘组合留 Phase C/#1063 | ✅ |
| 明确与流式加载的分片/页边界兼容 | §4 契约（64 B 对齐、4 页/slice 默认、SliceDir/PageDir/PhysOrder、Range 字节段独立解码 API、`VSL1` 自描述头 + 独立/整体 CRC、根页 RootData、引导/按需边界、URL/缓存 key、错误重试与回退）；测试覆盖 pagesPerSlice 1/3/4/200 与 slice 独立字节解码/拼装 | ✅ |
| 许可合规与资产纪律 | 新增源码/工具/文档为 feng3d 原创 MIT；未新增 VM 复用文件、未搬运 VM 运行时/大资产/第三方素材；既有 `THIRD_PARTY_NOTICES.md`/`LICENSE-APACHE-2.0`/`scripts/check-license-compliance.mjs` 保留并保持通过（复用 `tools/vgm-offline/vgm-meta.mjs` 已登记）；大资产/生成产物在 `.gitignore` 的 `tools/vgm-offline/out/` 或 `tmp/`，不入库；文档/PR 无本机绝对路径 | ✅ |

---

## 10. 已知限制、风险与 M2 后续拆分

1. **元数据未做熵压缩**：VMT3 原样存储（`citadel_1024` 3.62 MB，占总包 5.7%）。Order-1 rANS 元数据（参考 deflate 2.39 MB）预计可省 ~1.2 MB（总包 ~40.7%）；作为后续 metadata codec 版本化加入，不破 VGC1 v1。
2. **VMT3 是有损量化**：页载荷/拓扑/精确字段 bit-exact，但簇组球/误差为 `uf16`+16-bit 量化、cullSphere 相对 8-bit 量化（保守半径不缩小）。对依赖精确簇球/误差的下游（如未来 CPU 参考与 GPU 逐簇对比）需按 §3.4 容差比较或使用 RAW codec。VMT3 对仅根页/根组球过大资产会回退 RAW（`cube.vgm` 实测）；其它资产若触发回退将增大元数据体积，需在 Phase B 检查量化边界（可提高根组球缩放或引入根组显式边界）。
3. **解码耗时比 `.vgm` 高 ~30%**：VGS1 熵解码 + VMZ8 重组/拷贝 + 校验开销；Phase B/后续可评估免重组直解（需先对齐 `decodeVmz8FromVgsStreamsInto` 的 posBits 缩放口径并验证 bit-exact）、复用 scratch、跳过冗余 CRC，以及 Web Worker 并行（#1059）。浏览器/GPU/Worker 口径未在本 Phase 量化（本表为 Node/CPU）。
4. **流式/页缓存/Worker 尚未实现**：本 Phase 只交付格式/分片契约、slice Range 独立解码 API 与独立 slice 测试；HTTP Range 服务器/`?r=start-end` 路由、Worker 解码池、GPU 页池淘汰/feedback/DAG 驻留、失败降级/完整性策略的端到端验证归 #1059（可直接消费 `parseVgc`/`decodeVgcRootPage`/`decodeVgcSliceRange`/`parseVgcCodebooks` 与 `physOrder`/`pidToPhysRank` 映射）。
5. **贴图/材质/多资产**：Phase A 不含 AVIF/WTX1 贴图封装、真实 PBR 贴图管线、多资产世界包（WMT1/WTX1 兼容或新 WMT2）、整站打包与带宽测量；归 #1060 Phase B（需负责人决策真实素材/托管/是否与 VM 包布局兼容）。
6. **测试覆盖范围**：13 项用例覆盖格式往返/边界/错误/分片/运行时接入；未做随机模糊测试（fuzz）、10M+ 大资产在 CI 的端到端编码（大资产不入库，靠脚本本地复现）、跨 Node 版本/浏览器兼容矩阵；归 #1065 Phase B/C 与 #1063。`cube.vgm` 之外极小/退化网格（零面积/空页/非水密合成夹具）的编解码组合留 #1065。
7. **与 VM 原型格式的互操作**：VGC1 为 feng3d 自有容器，不与 VM `.vgs`/`VMS1`/`WMT1` 文件直接互通；VGS1 页记录/码本与 VMT3 布局保持兼容以便对照与工具互通。若需与 VM 资产互转，后续可加转换脚本（Phase B/决策项）。

---

## 11. 许可与来源声明

- 本 Phase 新增文件：`tools/vgm-offline/vgc-codec.mjs`、`pack-vgc1.mjs`、`verify-vgc.mjs`、`packages/virtual-mesh/src/format/vgc-format.ts`、`vgs1-decoder.ts`、`vgc-decode.ts`、`test/vgc-codec.spec.ts`、`test/vgc-codec-bench.spec.ts`、`scripts/bench-virtual-mesh-codec.mjs`、`docs/virtual-mesh-codec.md`、`docs/benchmarks/1060-codec-bench.*` 均为 feng3d 贡献者原创（MIT），未拷贝 webgpu-virtual-mesh 源码或着色器。
- 复用/依赖的既有第三方文件：`tools/vgm-offline/vgm-meta.mjs`（Apache-2.0，已在 `THIRD_PARTY_NOTICES.md` 与 `scripts/check-license-compliance.mjs` 的 `REUSED_FILES` 登记）；VGS1/VMT3 格式与 rANS/Edgebreaker/3D-Hilbert 思路借鉴自上游公开实现（commit `563e2b04…`），仅借鉴算法/格式并独立实现。
- 未搬运上游大资产、世界素材、贴图或运行时源码；`citadel_512/1024` 由仓库内 `tools/vgm-builder` 程序化生成、仅本地/工作区存在，不入库；`citadel_128.vgm` 为仓库既有已跟踪小资产。
- 未新增 `THIRD_PARTY_NOTICES.md` 条目/`REUSED_FILES` 条目（无新增复用文件）；商标禁用词/本地绝对路径门禁与 `check-license-compliance.mjs` 保持通过。

---

## 12. Phase B 更新：VGC1 v1.1 与 VMR3 元数据熵压缩（metadataCodec=3）

> 本节为 #1060 Phase B 对 Phase A 契约的**向后兼容扩展**；Phase A 的 v1.0 字段语义/页记录/分片布局全部保持不变。
> 贴图容器 VTC1、多资产世界包 VWP1、示例页与 Phase B 量化/AC 表见 [virtual-mesh-world.md](./virtual-mesh-world.md)。

### 12.1 版本与兼容策略（扩展 §6.2）

- Header `minorVersion`：`0` = Phase A v1.0；`1` = Phase B v1.1（新增 `metadataCodec=3`）。解码器支持 `minor ∈ {0,1}`，
  更高 minor 拒绝（提示更新解码器）；`metadataCodec=3` 要求 `minor>=1`（不一致拒绝）。**旧 v1.0 解码器按既有规则
  （`minor>0` 拒绝）明确拒绝 v1.1 文件**，旧 `.vgm`/v1.0 `.vgc` 仍可被新解码器读取。
- 编码器 `encodeVgc1(input, { metadataCodec: 'auto' | 'vmt3' | 'vmr3' })`（默认 `auto`）：
  - `vmt3`：强制 Phase A 口径（VMT3/RAW，minor=0），`citadel_128` 输出 sha256 `1841d6c9…` 与 Phase A 逐字节一致；
  - `auto`：优先尝试 VMR3，仅当 `VMR3 字节 < VMT3 字节` 时使用 codec 3 并写 minor=1，否则回退 VMT3 codec 1 + minor=0；
    极小/仅根页资产（如 `cube.vgm`）仍回退 RAW prefix codec 2 + minor=0；
  - `vmr3`：要求 VMR3（VMT3 无法表示时抛错）。
- 确定性：同输入 + 同 `pagesPerSlice` + 同 `metadataCodec` 输出逐字节一致（无时间戳/随机数）。

### 12.2 VMR3 容器格式（metadataCodec = 3）

`metadataOffset..+metadataStoredBytes` 存储 VMR3 包装（外层段 CRC `header.metadataCrc32` 覆盖整个存储段）：

```text
Header 32 B (little-endian):
  0  u32 magic = 'VMR3' (0x33524d56)
  4  u16 version = 1
  6  u16 headerBytes = 32
  8  u32 rawBytes            原始 VMT3 payload 字节数（不含 RootData 根页区）
  12 u32 rawCrc32            CRC32(raw VMT3 payload)
  16 u32 blockSize           编码块大小（默认 16384）
  20 u32 blockCount          ceil(rawBytes / blockSize)（rawBytes=0 时 0）
  24 u32 storedBytes         整个 VMR3 存储段字节（= header.metadataStoredBytes）
  28 u32 headerCrc32         CRC32(Header[0..28))
Blocks[blockCount]:
  u32 rawLen                 本块原文长度（1..blockSize；最后一块可更小）
  u32 storedLen              本块后续字节 = 2 + tableBytes + 16 + payloadLen
  u16 symCount               出现符号数 1..256
  symCount × [u8 symbol, uvarint freq (1..2048)]（符号升序、不重复；频次和 == 2048）
  u32 state[4]               rANS4 4 路初始终态
  payload[storedLen - 2 - tableBytes - 16]  （≤ 2×rawLen 量级；4 路交错按 gIdx&3）
```

- rANS4 约定与 VGS1 相同：`RANS4_BITS=11 / M=2048 / L=2^20`，4 路交错（`lane = gIdx & 3`），频次归一化同
  `vgm-meta`/VGS1 码本归一化（最小频次 1 求和 2048）；每块独立静态频次表（Order-0 块级自适应各元数据列分布）。
- 解码校验（运行时 `decodeVmr3`，`packages/virtual-mesh/src/format/vmr3-decoder.ts`）：magic/version/headerBytes/头 CRC/
  `storedBytes == wrapper.length`/blockSize 范围/blockCount 一致/`rawBytes` 安全上限（≤128 MiB 且 ≤
  `max(1 MiB, (stored−32)×64)`，防压缩炸弹）与块数上限；逐块 rawLen/storedLen/symCount/重复符号/频次和=2048/
  状态与载荷边界/4 路终态回 `L` 且恰好消费 payload/尾随字节/解码总字节 == rawBytes/`rawCrc32` 匹配；
  解压后 `reconstructFromVmt3`（VMT3 原有全部校验）还原 `VgmParsed`。任意失败抛带 `VGC1 VMR3` 前缀错误。
- 离线实现：`tools/vgm-offline/vmr3-codec.mjs`（`encodeVmr3` / `decodeVmr3` / `verifyVmr3Structure` / `vmr3Crc32`）。

### 12.3 量化结果（Node 22 / CPU，2026-12-17；数据 `docs/benchmarks/1060b-assets-bench.{json,csv,svg}`）

| 资产 | VMT3 总包 B | VMR3 总包 B | 总包占 `.vgm`（VMT3→VMR3） | 元数据 VMT3 B | 元数据 VMR3 B | 元数据节省 | 逐页 bit-exact |
|---|---:|---:|---:|---:|---:|---:|---|
| citadel_128 | 1,265,377 | 1,254,817 | 51.22% → 50.80% | 56,295 | 45,758 | −18.72% | 200/200 |
| citadel_512 | 17,424,675 | 17,146,211 | 45.10% → 44.38% | 904,190 | 625,689 | −30.80% | 2,978/2,978 |
| citadel_1024 | 63,993,848 | 62,818,296 | 41.50% → **40.74%** | 3,620,922 | 2,445,359 | **−32.47%** | 11,708/11,708 |

- `citadel_1024` 相对 M1 `VGS1+VMS1(gzip)` 62,099,119 B（40.3%）的额外开销从 Phase A **+3.05%（+1,894,729 B）**
  降到 **+1.16%（+719,177 B）**；页记录（VGS1 59,628,731 B）与 Phase A 完全一致，收益全部来自元数据。
- 运行时 parseVgc（含元数据解压/还原）citadel_1024 77.5 → 102.5 ms（3 次中位；共享主机波动，+25 ms 约整包 decode 0.4%）；
  全包解码 VMT3 5,805 ms vs VMR3 5,601 ms（噪声内；两口径逐页 bit-exact）。离线编码：citadel_1024 VMT3 7,275 ms /
  VMR3 7,141 ms（本次运行；Phase A 记录 5,007 ms，负载差异；VMR3 新增编码约 35 ms 量级）。
- 与 deflate 参考（2,393,238 B，计算自 VMT3 payload）相比 VMR3 大 ~2.2%，换来自包含同步解码、无 zlib/外部依赖。

### 12.4 错误/边界加固与测试

- fuzz 暴露并修复：离线 `verifyVgc1Structure` 对损坏头计数/偏移未早退导致巨量循环或 DataView 越界 → 增加计数上限
  （`P/N/sliceCount/pagesPerSlice`）、头 CRC/fileBytes/段 CRC/页边界早退与 root/slice 读越界守卫；VMR3 解码增加
  `rawBytes`/`blockCount` 上限；`packages/virtual-mesh/test/vgc-codec.spec.ts` 扩至 16 项（v1.0 兼容 sha、VMR3↔VMT3 bit-exact、
  VMR3 损坏/截断/版本不一致/尾随）；`test/vmr3-edge.spec.ts` 覆盖多尺寸块边界往返、块级损坏、VGC1/VMR3/VTC1/VWP1 确定性模糊。
- 后续优化（Phase C）：VMR3 逐块 LUT/scratch 复用（降低 +25 ms parse）；免重组 VGS1→VMZ8 直解（需对齐 `posBits` 缩放口径）；
  元数据更强建模（Order-1/列级语义编码）与 gzip 参考进一步靠近。

---

## 13. Phase C 更新（#1060 Phase C）：VMR3 运行时解码展开、blockSize auto 与 fuzz 扩展

> 贴图/GPU 直传/AVIF·WTX1/VWP1 去重等 Phase C 内容见 [virtual-mesh-world.md](./virtual-mesh-world.md) §13；本节只记录 VGC1/VMR3 相关增量。
> canonical 基准：`docs/benchmarks/1060c-assets-bench.{json,csv}`（`runId=1060c-2026-12-17T09:10:35.879Z`、`gitHead/measuredCodeCommit=dac0a92a5a5ea8d8ff743edd2f3f68cf1498af93`、`workingTreeDirtyAtRun=false`、Node v22.24.0 / Windows 10 Pro / i7-10700F / 49,066 MB）；fuzz 报告 `docs/benchmarks/1060c-fuzz-report.json`（`f3d-vm-codec-fuzz/2`、同 gitHead、dirty=false）。

### 13.1 VMR3 运行时解码展开（默认生效，格式/字节不变）

- `packages/virtual-mesh/src/format/vmr3-decoder.ts`：4 路 rANS 解码按每组 4 符号展开（`x0..x3` 局部状态，消除逐字节 lane 分支与状态回写）；
  `rawLen % 4` 尾部仍按原 lane 顺序处理；所有校验（magic/版本/头 CRC/块边界/频次和/重复符号/终态/载荷长度/尾随/原始 CRC/安全上限）保持不变。
- 量化（canonical `vmr3.assets.*.vmr3DecodeMedianMs` / `runtimeDecodeVmr3MedianMs`，解码 9 次原始数组见 JSON `vmr3DecodeRawMs`/`runtimeDecodeVmr3RawMs`）：
  - `citadel_1024` 元数据 2,445,359 B：离线 Phase B 同算法循环 **31.517 ms** → 运行时展开 **23.851 ms（1.32×）**；
  - `citadel_128` 元数据 56,295 B（<1 ms/次）：**0.691 ms → 1.545 ms（0.45×，非加速）**，原始数组可见 JIT/调度双峰，不宣称加速；
  - 运行时 `parseVgc`（含解压 + `reconstructFromVmt3`，5 次中位）：`citadel_1024` VMT3 **42.822 ms** / VMR3 **63.839 ms**（额外 **21.018 ms**，≈ 全包 decode 0.4%，与 Phase B +25 ms 同量级）/ auto 65.596 ms；
    `citadel_128` VMT3 2.543 ms / VMR3 3.944 ms（额外 1.401 ms）/ auto 3.701 ms；
  - 与 Phase B 的编码字节/页记录完全一致；golden（`citadel_128` v1.1 sha256 `9dcca53a…`、`vmt3` sha256 `1841d6c9…`）不变。

### 13.2 `blockSize: 'auto'`（opt-in，向后兼容）

- `encodeVmr3(raw, { blockSize: 'auto' })` 在 `VMR3_AUTO_BLOCK_SIZES = [8192, 16384, 24576]` 逐个编码并取最小输出，`stats.auto=true`、`stats.autoTried=[...]`、`stats.blockSize` 为选中值；
  解码器原本即读取头内 `blockSize`（64..1 MiB），**无需修改解码格式**；Phase B 默认 `16384` 保持逐字节兼容（`pack-vgc1.mjs` 新参数 `--vmr3-block-size auto|<n>`，`encodeVgc1({ vmr3BlockSize })`，`stats.output.metadataVmr3BlockSize`）。
- 量化（canonical `vmr3.assets.*`）：
  | 资产 | VMT3 元数据 B | VMR3(16384) B | VMR3(auto) B（选中） | 节省 | 总包变化 |
  |---|---:|---:|---:|---:|---:|
  | citadel_128 | 56,295 | 45,758 | 44,660（8192） | −1,098 B（−2.40%） | 1,254,817 → 1,253,729（−1,088 B，50.80%→50.75%） |
  | citadel_1024 | 3,620,922 | 2,445,359 | 2,442,145（24576） | −3,214 B（−0.13%） | 62,818,296 → 62,815,096（−3,200 B，40.74%） |
- 编码耗时（canonical）：`citadel_128` VMT3 168.529 ms / VMR3 103.289 ms / auto 106.190 ms；`citadel_1024` VMT3 7,625.455 ms / VMR3 7,553.557 ms / auto 7,661.767 ms（auto 多试 2 个 blockSize，1024 约 +108 ms，相对 ~7.5 s 编码 ~1.4%；128 约 +3 ms）。
- 相对 M1 `VGS1+VMS1(gzip)` 62,099,119 B（40.3%，来源 `docs/virtual-mesh-codec.md` §5）：`citadel_1024` VMR3 默认 62,818,296 B = +719,177 B（+1.16%）。
- 结论：blockSize 调优对 1024 元数据收益有限（约 −0.13%），默认不启用，避免 golden/阈值漂移；更强建模（Order-1/列级语义、免重组直解）留后续。

### 13.3 fuzz / 回归（审核 P2-3 修复后）

- `scripts/fuzz-virtual-mesh-codec.mjs` 目标 6 个：VGC1、VMR3、VTC1、VWP1、WTX1、PNG；每目标加入确定性合法语料变体（VGC1 8 / VMR3 5 / VTC1 6 / VWP1 4 / WTX1 4 / PNG 5 个）并新增 VTC1 保留字节（40..59）翻转 + 重算头 CRC 的良性变异；
  `--iterations 2000 --seed 1060` canonical 实测（入库 `docs/benchmarks/1060c-fuzz-report.json`）：**accepted 516 / rejected 1484 / validVariantIters 285 / failures 0**，
  分目标 accepted/total：VGC1 76/334、VMR3 49/334、VTC1 96/333、VWP1 49/333、WTX1 151/333、PNG 95/333；确定性（同 seed 同结果）。
- `packages/virtual-mesh/test/texturesPhaseC.spec.ts` 10 条（含 VMR3 auto 取最小、默认 16384 逐字节不变、运行时展开解码覆盖 0/1/2/3/5/7/63/64/65/129/4095/4096/4097 字节尾部与多块 bit-exact）。
- `scripts/vm-asset-pipeline.mjs` 新增 Phase C 3 项检查（64² PBR → VTC1 4 通道 → WTX1 校验/回环），既有 Phase A/B golden 与 handoff/e2e 断言不变。

## 14. 核心冲刺 C 更新（#1060 剩余）：真实素材 normal Cb-null 与 BC 直传/mip 衔接

> 状态：**现行（2026-12-18）**。量化/证据见 [`benchmarks/1061e-parity-metrics.json`](./benchmarks/1061e-parity-metrics.json) 与 [`virtual-mesh-parity-render.md`](./virtual-mesh-parity-render.md) §8。

- 离线真实素材基准（`tools/vgm-offline/build-real-pbr-bench.mjs`）：normal 语义应用 BT.709 Cb-null 2 通道（`applyCbNull`，`avifCbNull=true`）；
  2K 4 通道 AVIF 1,127,042 → **1,117,528 B**（normal 113,278 → 103,764 B；1K normal 32,380 → 29,331 B）；normal 指标按 R/G 比并 XY 重建 Z
  （2K PSNR 44.57 dB / 法线角 0.62°；1K 42.99 dB / 0.73°）。
- 运行时/引擎：`createVtc1GpuTextureData`（BC1/BC5/BC4x3 + CPU mip 链，256 B 行对齐逐层 `TextureDataSource`）与 `@feng3d/webgpu`
  压缩纹理写入/usage/显存支持，使真实 VTC1 材质真正走 BC 直传并可回退 RGBA8；2K 4 通道 GPU 纹理字节 19,573,512 vs 89,478,480 B（−78.13%）。
- 边界：Cb-null 仅用于 normal（ORM 保留 RGB 以保 metalness B）；AVIF 仍 CPU 解码后 RGBA8 上传；BC mip 为 CPU 重编码（2K 4 通道约 1.2 s 额外 CPU）；
  `1060c-assets-bench` 与 §13 canonical 为 Phase C 历史数据，本批未改其数字。
