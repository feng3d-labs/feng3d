# 虚拟几何离线资产管线（M1 #1053）：10M+ 静态模型 → 簇 DAG + 最小静态打包

> 状态：**现行**。本文件记录 M1 #1053 离线资产管线的可复现步骤、格式布局、实测数据、VM 同口径对照、许可合规与已知限制；证据日志与生成资产存放于工作区（不入库），仓库只保留工具源码与文档。

- 关联 issue：[feng3d-labs/feng3d#1053](https://github.com/feng3d-labs/feng3d/issues/1053)（M1 里程碑 #10）
- 分支：`feat/virtual-mesh-offline-pipeline`（基于 `origin/master` `4ddb05a3c234f8c50ef550ad77d35d74f108a8ef`）
- 参考项目：`webgpu-virtual-mesh`（Apache-2.0，锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`）
- 第三方声明：[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)；许可证副本：[LICENSE-APACHE-2.0](../LICENSE-APACHE-2.0)
- 对应验收规范：《feng3d 虚拟几何原型（M1）任务验收规范与 PR 验收模板》（外部标准文档，不在本仓库；仓库内只引用其口径）

## 1. 目标

为 1 个 10M+ 源三角形的静态模型跑通虚拟几何离线管线：源网格 → 微簇切分（≤128 tri/簇、`targetG=8` 边界锁定 + QEM 简化、FEM L2、法锥）→ 簇 DAG/LOD 层级 → 16 KB 页（VMZ8）→ `.vgm` v3 → 最小静态打包（VGS1/VMS1/WMT1，以及可选 WTX1 贴图子集），并给出可重复命令、解析校验、量化数据与 VM 同口径对照。

## 2. 范围 & 非目标

**本 PR 范围**

- Vendor 上游离线工具链：`tools/vgm-builder/`（5 个 C++ 源文件，C++20 + OpenMP）与 `tools/vgm-offline/`（`vgm-meta.mjs`、`compress-textures.py`、改写的最小打包器 `pack-static-min.mjs`）。
- 新增可重复脚本：编译（`build-vgm-builder.sh`）、一条命令构建 + 计时 + 峰值内存 + sha256 + 校验（`build-asset.sh`）、WSL 依赖安装（`setup-wsl-deps.sh`）、`.vgm` 结构校验（`verify-vgm.mjs`）、打包产物校验（`verify-pack.mjs`）、合成贴图夹具（`make-test-textures.py`）。
- 实测 10M+ 资产（`citadel --res 1024`：12,582,912 源三角形）两次重复构建、`.vgm` 结构校验、最小静态打包（VGS1/VMS1/WMT1）与贴图子集（WTX1/AVIF 4:4:4）冒烟、重复打包一致性校验。
- 许可合规：`LICENSE-APACHE-2.0`（与上游 sha256 一致）、`THIRD_PARTY_NOTICES.md`、复用/修改文件头声明。
- 生成资产/日志不入库：`.gitignore` 忽略 `tools/vgm-builder/vgm-builder`、`tools/vgm-builder/out/`、`tools/vgm-offline/out/`、`tools/vgm-offline/.cache/`；大资产/构建日志输出到已忽略的 `tools/vgm-offline/out/` 或仓库外的工作区/外部产物目录（例如 `out/citadel_1024.vgm`）即可，不随仓库提交。

**非目标（留到 M2）**

- HTTP Range 分片、Worker 解码池、GPU 页池/淘汰/feedback → #1059。
- rANS/VMZ8 编码优化、页打包与带宽优化、贴图压缩与完整 PBR 资产管线 → #1060。
- 5 个 demo 世界的全量整站打包（Vite `dist/`、`_headers`、`report/`、全部世界贴图与多资产 WMT1）与多模型批处理/CI 全自动资产构建 → #1060/#1063。
- 运行时 TS 解码/渲染集成（`vgm-format.ts` 等）由 #1054/#1055 负责；本 PR 不改 `@feng3d/*` 运行时代码。
- 单元测试与边缘情况覆盖 → #1065（M1 原型阶段不因缺少完整单测/边缘覆盖阻塞，见验收规范 §3.4）。

## 3. 输入模型与资产清单

主资产使用 `vgm-builder` 内置程序化预设 `citadel`（`Basalt Citadel`，代码内生成，无第三方素材/许可限制；`--res N` 生成 `12*N*N` 个源三角形，`N=1024` 即 12,582,912）。仓库内不提交任何 `.vgm`/`.vgs` 大资产；小资产（如 `--res 128`，196,608 tri，2.36 MiB）也可用同一命令现场生成。外部模型路径 `--input <mesh.obj>`（支持 OBJ 顶点/面，不读取 MTL/贴图）与 `--vmesh2 <mesh.vmesh2>`（上游私有 UV/法线网格中间格式）均保留并做了冒烟验证：

- OBJ 冒烟：12-triangle cube → 1 簇 / 1 页 / 439 B，校验 OK。
- `.vmesh2` 冒烟：Poly Haven CC0 `coastal_cliff_01`（round 1 下载并转换，`vmesh2` sha256 `ab29b367f13965d69535abb986738ce60bd6ce5b8a42b72f5982998ed1bc6f32`，461,824 源三角形）→ 8,666 簇 / 12 LOD / 520 页 / 6.15 MiB / 13.95 B/源三角，构建 2.37 s（wall 2.55 s，峰值 RSS 72,592 KB），`vgm` sha256 `a4beef425c9a35f7c429fb96ee9e213b815df054b4ba8a8382db2ac3e94f4839`；素材 CC0 1.0（Poly Haven），不随仓库分发。

## 4. 工具链环境（实测）

| 组件 | 版本 / 路径 |
|---|---|
| 主机 / WSL | Windows 10 19045（i7-10700F 8c16t / 48 GB RAM）上的 WSL2 Ubuntu 24.04.5 LTS |
| C++ | g++ 13.3.0（Ubuntu 13.3.0-6ubuntu2~24.04.1），`-O3 -std=c++20 -fopenmp -Wall -Wextra` |
| Node.js | 22.24.0（运行打包器与校验脚本；Windows 与 WSL 均可） |
| Python | 3.12.3 + Pillow 13.0.0 + pillow-avif-plugin 1.6.0 + numpy 2.5.5（venv `/opt/ci/vgm-py`） |
| AVIF 编码器 | `avifenc` 1.0.4（Ubuntu `libavif-bin` 包；dav1d 1.4.1 / libgav1 0.18.0 / aom 3.8.2） |

依赖安装（WSL2/Ubuntu，一次即可；PyPI 默认走阿里云镜像，可用 `PIP_INDEX_URL` 覆盖）：

```bash
# 方式 A（推荐）：安装 apt 依赖（libavif-bin/avifenc、python3-venv、python3-pip）并创建默认 venv
#   /opt/ci/vgm-py（root 安装，普通用户可读可执行）
sudo bash tools/vgm-offline/setup-wsl-deps.sh

# 方式 B：把 venv 放到当前用户目录（避免写 /opt；apt 依赖已装时普通用户可直接运行，
#   否则先按方式 A 或执行 `sudo apt-get install libavif-bin python3-venv python3-pip`）
VENV_DIR="$HOME/.venvs/vgm-py" bash tools/vgm-offline/setup-wsl-deps.sh
# 对应第 5 步贴图打包命令把 `--python` 改成：
#   --python "$HOME/.venvs/vgm-py/bin/python"
```

> 提示：非 root 运行 `setup-wsl-deps.sh` 且缺少 apt 依赖时，脚本会提示改用 `sudo bash tools/vgm-offline/setup-wsl-deps.sh`（或 `sudo env VENV_DIR="$HOME/.venvs/vgm-py" ...`）并退出。
> 离线脚本用系统 Node 直接运行、无需 `npm install`；仅仓库 CI 门禁（如 `npm run lint:ci`）需要 `npm ci`。

## 5. 复现命令

以下命令在 WSL2 Ubuntu 24.04 中、仓库根目录执行（Windows 侧可通过 `wsl -d Ubuntu-24.04 -- bash -lc 'cd /mnt/<drive>/<path-to-feng3d> && ...'` 等价调用；`vgm-builder` 需在 Linux/WSL 编译）：

```bash
# 1) 编译 vgm-builder（约 10 s，0 warning；产物 tools/vgm-builder/vgm-builder 不入库）
bash tools/vgm-offline/build-vgm-builder.sh

# 2) 一条命令生成 10M+ 资产：自动编译（若缺失）+ /usr/bin/time -v + 日志 + sha256 + 结构校验
bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm

# 小资产冒烟 / 同参数基线 / 外部模型
bash tools/vgm-offline/build-asset.sh --preset citadel --res 128  --out tools/vgm-offline/out/citadel_128.vgm
bash tools/vgm-offline/build-asset.sh --preset citadel --res 512  --out tools/vgm-offline/out/citadel_512.vgm
bash tools/vgm-offline/build-asset.sh --input model.obj   --out tools/vgm-offline/out/model.vgm
bash tools/vgm-offline/build-asset.sh --vmesh2 model.vmesh2 --out tools/vgm-offline/out/model.vgm

# 3) 结构/完整性校验（头、簇表、页目录、组 DAG、VMZ8 页头、无 NaN、跨表不变量）
node tools/vgm-offline/verify-vgm.mjs tools/vgm-offline/out/citadel_1024.vgm

# 4) 最小静态打包（3D-Hilbert 重排 → VGS1/VMS1/WMT1；--verify 对所有页做 rANS 逐字节回环校验）
node tools/vgm-offline/pack-static-min.mjs \
  --vgm tools/vgm-offline/out/citadel_1024.vgm --id citadel_1024 \
  --out tools/vgm-offline/out/pack-citadel_1024 --world citadel_demo --verify
node tools/vgm-offline/verify-pack.mjs tools/vgm-offline/out/pack-citadel_1024

# 5) 贴图子集 WTX1 + AVIF 4:4:4 冒烟（合成夹具；真实世界贴图不在本 PR 范围）
python3 tools/vgm-offline/make-test-textures.py tools/vgm-offline/out/test-textures
node tools/vgm-offline/pack-static-min.mjs \
  --vgm tools/vgm-offline/out/citadel_128.vgm --id citadel_128 \
  --out tools/vgm-offline/out/pack-citadel_128-tex --world citadel_demo --verify \
  --texture-dir tools/vgm-offline/out/test-textures \
  --textures test_diff.jpg:diff,test_nor.jpg:nor_xy,test_arm.jpg:arm_xy \
  --python /opt/ci/vgm-py/bin/python
# 若用方式 B 的 $HOME/.venvs/vgm-py，则把 --python 改为：
#   --python "$HOME/.venvs/vgm-py/bin/python"
node tools/vgm-offline/verify-pack.mjs tools/vgm-offline/out/pack-citadel_128-tex
```

`build-asset.sh` 在输出 `.vgm` 旁写出：`<name>.build.log`（完整构建日志）、`<name>.time.log`（`/usr/bin/time -v` 峰值 RSS 等）、`<name>.vgm.sha256`、`<name>.verify.log`（校验输出）；`pack-static-min.mjs` 在输出目录写出 `manifest.json`（输入/输出大小与 sha256、打包统计、贴图指标；不含时间戳，可逐字节比较）。

## 6. `.vgm` v3 与打包容器字段布局

`.vgm` v3（由 `tools/vgm-builder/vgm_format.hpp` 定义，全部 little-endian），文件按以下顺序连续布局：

| 段 | 偏移 / 大小 | 字段 |
|---|---|---|
| `FileHeader` | 0，128 B | `magic`=`VGM3`(0x334d4756)、`version`=3、`flags`（bit3 HAS_UVS、bit4 BITPACKED、bits8..12 posBits）、`totalClusters`、`totalPages`、`rootPageCount`、`maxLodLevel`、`sourceTriangleCount`、`sourceVertexCount`、`totalDagTriangles`、`maxPageBytes`、`totalGroups`、`aabbMin[4]`、`aabbMax[4]`、`clusterMetaOffset`、`pageTableOffset`、`groupDirOffset`、`groupDepsOffset`、`pageDataOffset`、`totalGroupDeps`、`rootGroupId` |
| `ClusterMeta[totalClusters]` | 128 起，80 B/簇 | `cullSphere[4]`、`ownSphere[4]`、`parentSphere[4]`、`ownError`、`parentError`、`normalConePacked`（snorm8 xyz + cutoff）、`pageAndChildPage`（低 16 位 pageId / 高 16 位 childPageId，0xFFFF 无效）、`childGroupId`（0xFFFFFFFF 无效）、`clusterDataOff`（页内 u32 字偏移）、`vertCountTriCnt`（低 16 vertCount / 高 16 triCount）、`lodAndGroup`（低 8 lodLevel / 高 24 groupId） |
| `PageDirEntry[totalPages]` | 32 B/页 | `byteOffset`(u64)、`byteSize`（VMZ8 wire 字节）、`decodedByteSize`（GPU pagePool 解码字节，≤ `maxPageBytes`）、`clusterStart`、`clusterCount`、`groupCount`、`lodLevel` |
| `GroupDirEntry[totalGroups]` | 16 B/组 | `pageId`（0xFFFF 表示未使用的顶层槽位）、`parentGroupOffset`、`parentGroupCount`、`lodLevel`；随后是 `u32 totalGroupDeps` 的父组 id 列表 |
| 对齐填充 + 页数据 | `pageDataOffset` 16B 对齐起 | 每页一个 VMZ8 blob，页目录按顺序连续存放，文件末尾即最后一页末尾 |

`VMZ8` 页（`0x385a4d56`，92 B 头）：`magic`、`decodedByteSize`、`clusterCount`、`flags`（bit0 hasUVs、bit1 posBits==15、bit4 VMZ8）、`streamLens[19]`，随后 `clusterCount*2` 字节簇头与 19 条 SoA 流；`92 + clusterCount*2 + sum(streamLens) == byteSize`。页 0 为常驻根页（打包多个粗 LOD 层），其余页的 `lodLevel` 与该页簇的 LOD 一致。上游 builder 会为少量未使用的最高 LOD 组保留 `pageId=0xFFFF`、`parentGroupCount=0` 的占位项，校验脚本显式允许该形态且要求无簇引用它们。

> 注：上游构建器日志仍显示 `VMZ3 pre-encoded wire` 旧称（历史命名残留），实际页格式/magic 为 `VMZ8`（0x385A4D56），已由 `verify-vgm.mjs` 逐页校验。

最小静态打包容器（由 `pack-static-min.mjs` 产出，均 little-endian）：

- `VGS1`（`vgs/<id>.vgs`）：非根页按 `(LOD 降序, 3D-Hilbert 质心升序)` 重排后逐页编码的 rANS4（11-bit 4 路，6 上下文 Order-1 Edgebreaker）记录流，无整体头；总字节数记录在 VMS1 中。
- `VMS1`（`meta/<id>.vmt3.gz`，gzip 后）：32 B 头 `magic`=`VMS1`(0x31534d56)、`vmt3Len`、`vgsFlags`、`totalPages`、`rootPages`、`numCodebooks`、`inlineVgsLen`（≤64 KiB 的小资产内联，本资产为 0）、`cbBlobLen`；随后为 `VMT3`（`0x33544d56`）元数据块、`physToPid[u32]`（非根页数）、`physBytes[u32]`、码本块、可选内联 VGS1。总长 = `32 + vmt3Len + nonRoot*8 + cbBlobLen + inlineVgsLen`。
- `WMT1`（`meta/world_<wid>.wmeta.gz`，gzip 后）：`magic`=`WMT1`(0x31544d57)、`assetCount`，逐项为 `idLen(u16) + id + 4B 对齐 + vms1Len(u32) + VMS1 + 4B 对齐`；最小打包器对单资产包一层（`assetCount=1`）。
- `WTX1`（`tex/world_<wid>.wtex`）：`magic`=`WTX1`(0x31585457)、`textureCount`，逐项为 `urlLen(u16) + mimeCode(u16, 0=image/avif, 2=image/jpeg) + dataLen(u32) + url + data`。

VMZ8 页的运行时完整解码（Edgebreaker/seam zipper/预测解码）不在本 PR 范围（`meshlet-decoder.ts` 移植由 #1055 负责）；离线打包阶段已对每一页执行「编码后立即用内置 rANS 解码器逐字节回环比对」，`--verify` 覆盖全部 11,707 个非根页。

## 7. 实测结果

### 7.1 构建（WSL2 Ubuntu 24.04.5 / g++ 13.3.0 / 8 逻辑核；`/usr/bin/time -v`）

| 输入（命令） | 源三角形 | 簇 / LOD / 页 / groups | DAG 三角形 | 产物大小 | B/源三角 | 构建耗时（builder / wall） | 峰值 RSS | sha256 |
|---|---:|---|---:|---:|---:|---|---:|---|
| `citadel --res 1024`（run1） | **12,582,912** | 226,443 / **16** / 11,708 / 25,551 | 25,139,295 | 154,191,370 B（147.05 MiB） | 12.25 | **67.75 s / 67.96 s** | 1,469,516 KB（1,435.1 MiB ≈ 1.40 GiB） | `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746` |
| `citadel --res 1024`（run2，重复构建） | 12,582,912 | 同上 | 25,139,295 | 154,191,370 B | 12.25 | 71.48 s / 71.69 s | 1,469,464 KB | `a3c73822…ddd746`（`cmp` 逐字节一致） |
| `citadel --res 512` | 3,145,728 | 56,572 / 14 / 2,978 / 6,365 | 6,284,216 | 38,639,096 B（36.85 MiB） | 12.28 | 15.55 s / 15.72 s | 370,700 KB（362.0 MiB） | `96b1792e87b0a7821750acc57299ccb4767e79d36b8528fb804bae3d5b11f4e2` |
| `citadel --res 256` | 786,432 | 14,115 / 12 / 767 / 1,593 | 1,570,490 | 9,727,599 B（9.28 MiB） | 12.37 | 3.78 s / 3.95 s | 103,740 KB | `85731b4d0c2cfa67db36e5d8770e8a9ba25b13b9c58455379fb7a3e8c36a4c12` |
| `reliquary --res 512` | 262,144 | 4,706 / 10 / 270 / 524 | 522,804 | 3,371,737 B（3.22 MiB） | 12.86 | 1.35 s / 1.52 s | 38,288 KB | `27a26954161eb0d0062b1f7e0d174f9cbe944b42739389eb5b1b7a7b61fc403a` |
| `citadel --res 128`（小冒烟/贴图包） | 196,608 | 3,520 / 10 / 200 / 405 | 392,182 | 2,470,327 B（2.36 MiB） | 12.56 | 1.04 s / 1.21 s | 29,808 KB | `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646` |
| `--vmesh2 coastal_cliff_01`（CC0） | 461,824 | 8,666 / 12 / 520 / 1,272 | 926,639 | 6,443,911 B（6.15 MiB） | 13.95 | 2.37 s / 2.55 s | 72,592 KB | `a4beef425c9a35f7c429fb96ee9e213b815df054b4ba8a8382db2ac3e94f4839` |
| `--input cube.obj`（12 tri 冒烟） | 12 | 1 / 1 / 1 / 1 | 12 | 439 B | 36.58 | 0.01 s / 0.26 s | 4,444 KB | `76d8adbbc9005ddeffb5496dc70e037642e6c254223cd0615e7a3f91c5a06841` |

- 主资产来源：生成器源码为本分支 `tools/vgm-builder`（源自 VM commit `563e2b04`，本 PR 未改算法），预设 `citadel --res 1024`（程序化生成 `12*N*N` 三角形，非外部源网格）；表中 sha256 为生成资产 `.vgm` 的校验和，不是外部源模型校验和。
- 重复构建确定性：`citadel --res 1024` 两次运行（间隔约 60 s、同一命令、默认 OpenMP 8 线程）产物 sha256 完全一致且 `cmp` 逐字节相同（`REPEAT_BUILD=IDENTICAL`）。
- 10M+ 日志关键行：`Source tris: 12582912`、`DAG clusters: 226443 across 16 LOD levels`、`DAG total tris: 25139295`、`Streaming pages: 11708 (root pinned: 1)`、`File size: 147.05 MB (12.25 B/source tri incl. full LOD DAG)`、`Done in 67.75 s`；`Per-group DAG: 25551 groups, avg 2.29 parent groups/group | Bit-packed GPU pool total: 151.10 MB across 11708 pages`。
- LOD 分布（LOD0→15 簇数）：`[106941, 58683, 30186, 15245, 7652, 3855, 1928, 970, 486, 242, 128, 64, 30, 15, 10, 8]`；LOD0 簇三角形合计 = 12,582,912 = 源三角形；全 DAG 簇三角形合计 = 25,139,295 = `totalDagTriangles`；最大簇 128 tri / 144 vert；全部 `maxDecodedBytes=16384`。

### 7.2 结构/完整性校验（`verify-vgm.mjs`）

对 10M+ 资产输出摘要（命令退出码 0，`RESULT=OK`）：

```text
file=out/run1/citadel_1024.vgm bytes=154191370 (147.05 MB, 12.25 B/source tri)
magic=VGM3 version=3 sourceTris=12582912 sourceVerts=6291458 totalDagTris=25139295 totalClusters=226443 totalPages=11708 rootPages=1 lodLevels=16 (maxLod=15) totalGroups=25551 totalGroupDeps=58395 rootGroupId=25550 unusedTopGroups=1
pages: maxPageBytes=16384 maxWireBytes=14893 maxDecodedBytes=16384 | clusters: maxTris=128 maxVerts=144 leafTriSum=12582912 leafVertSum=8344663
lodCounts=[106941,58683,30186,15245,7652,3855,1928,970,486,242,128,64,30,15,10,8]
aabbMin=[-3.6041905879974365,-2.0649869441986084,-3.9354496002197266] aabbMax=[3.767916202545166,5.696436882019043,3.9018146991729736] nanClusters=0
RESULT=OK
```

校验覆盖：魔数/版本/AABB 有限且 min≤max；元数据偏移连续与 16B 对齐；簇表每条 80 B 的球/误差无 NaN/Inf、`ownError∈[-1,1e30]`、`parentError∈[0,1e30]`、`lod≤maxLod`、`groupId/childGroupId/pageId/childPageId` 范围、`vertCount≤256`、`triCount≤128`；页目录偏移连续且不越界、`decodedByteSize≤maxPageBytes`、每页 VMZ8 magic/decoded 大小/簇数/flags/`92+2*clusterCount+sum(streamLens)==byteSize`；簇→所属页映射与页 LOD 一致（根页 0 允许多个粗 LOD）；组目录/父组依赖范围；叶子簇三角形和 = 源三角形、全簇三角形和 = DAG 三角形和。所有已构建资产（含 cube 与 coastal）均 `RESULT=OK`。

> 簇 DAG 完整性/单调性不变量（无环、无悬空、根覆盖、叶覆盖计数守恒、误差/包围体/LOD/页/组依赖集合一致）另由 `tools/vgm-offline/verify-vgm-invariants.mjs` 独立校验：`node tools/vgm-offline/verify-vgm-invariants.mjs <asset.vgm>`。小型确定性测试夹具、manifest（字节数/sha256/双次构建确定性）与本地 `citadel_128` 抽查结果见 [virtual-mesh-tests.md](./virtual-mesh-tests.md)。

### 7.3 最小静态打包（VGS1 / VMS1 / WMT1，`--verify` 全页回环校验）

| 资产 | 输入 `.vgm` | 非根页 / 码本 | VGS1 | VMS1+gzip | WMT1+gzip | 打包耗时 | 校验 | VGS1 sha256 |
|---|---|---:|---:|---:|---:|---|---|---|
| `citadel_1024`（run1） | 147.05 MiB | 11,707 / 5 | 59,628,731 B（56.87 MiB，38.7%） | 2,470,388 B（2.36 MiB） | 2,470,426 B | 8.02 s | `RESULT=OK`，全部页逐字节 | `08cdef5c4f033e2635c8f48480b863f8629fb029d196393df208d06b80016fcf` |
| `citadel_1024`（重复） | 147.05 MiB | 11,707 / 5 | 59,628,731 B（同 sha） | 2,470,388 B | 2,470,426 B | 7.78 s | `RESULT=OK` | 同上；`vgs/meta/manifest` 与 run1 `cmp` 完全一致 |
| `citadel_512` | 36.85 MiB | 2,977 / 5 | 16,307,144 B（15.55 MiB，42.2%） | 633,341 B（0.60 MiB） | 633,370 B | 2.09 s | `RESULT=OK` | `b50ed207d2ce1107a6a39bb3c4c3996731321c2ae918c9c8ab1832178163cb77` |
| `citadel_128`（含 WTX1） | 2.36 MiB | 199 / 5 | 1,165,372 B（1.11 MiB，47.2%） | 61,378 B | 61,407 B | 0.52 s | `RESULT=OK` | `15fdb1ed44db25440d8596430b8fade1e9c099c6c4cd2778c6ed041b28f7c728` |

- `citadel_1024` 重复打包：VGS1/VMS1/WMT1/`manifest.json` 与首次运行逐字节一致（两次独立运行，8.02 s / 7.78 s）。
- `citadel_1024` 打包后主载荷 VGS1 59,628,731 B + VMS1 2,470,388 B = 62,099,119 B（59.22 MiB），相对 `.vgm` 为 40.3%，约 4.94 B/源三角形（压缩比 2.48×）。
- 校验覆盖：打包器内每页编码后立即用内置 rANS4/Order-1 解码器逐字节回环比对（`--verify` 覆盖 11,707/11,707 页）；`verify-pack.mjs` 独立校验 manifest 大小/sha256、VMS1/VMT3 头与总长公式、WMT1 内嵌 VMS1 与独立 VMS1 逐字节一致、WTX1 条目与 AVIF/JPEG 文件签名。

### 7.4 贴图子集冒烟（WTX1 + BT.709 AVIF 4:4:4，合成夹具）

`make-test-textures.py` 生成 3 张 256×256 合成 JPEG（非第三方素材），经 `compress-textures.py`（Pillow 13.0.0 + pillow-avif-plugin 1.6.0 + numpy 2.5.5 + avifenc 1.0.4）压缩并由 `pack-static-min.mjs` 封入 `WTX1`（2,444 B）：

| 贴图（合成） | kind | 原始 JPEG | AVIF 输出 | PSNR | 法线角度误差 | 编码器返回 |
|---|---|---:|---:|---:|---:|---|
| `test_diff.jpg` | `diff`（q=62） | 16,531 B | 941 B | 43.46 dB | — | mimeCode=0 (AVIF) |
| `test_nor.jpg` | `nor_xy`（q=66，Cb-null） | 19,509 B | 891 B | 43.91 dB | 1.02° | mimeCode=0 (AVIF) |
| `test_arm.jpg` | `arm_xy`（q=58，Cb-null） | 16,851 B | 515 B | 43.62 dB | — | mimeCode=0 (AVIF) |

合计 52,891 B → 2,347 B（-95.6%，合成低熵图案，**不可**当作真实世界贴图压缩率）；`citadel_128` 带贴图打包两次（含 WTX1/manifest）逐字节一致。

> 范围界定：WTX1 仅用 3 张合成夹具验证可选打包路径，不包含真实 PBR 贴图压缩/优化，完整贴图管线归 #1060。

## 8. 与 webgpu-virtual-mesh 对照

**机制对照**：`.vgm` 构建器（微簇 ≤128 tri、`targetG=8` 边界锁定 + QEM 简化、FEM L2 法锥、16 KB VMZ8 页、组 DAG）与打包算法（3D-Hilbert 重排、VMT3/VMS1、rANS4 + Order-1 Edgebreaker `VGS1`、WMT1、AVIF 4:4:4 `WTX1`）均来自 VM `tools/`（Apache-2.0，commit `563e2b04`）；本 PR 只做最小子集适配（见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)）。**未复用** VM 运行时 `src/engine/**`、世界与 demo 素材。

**同口径离线指标对比**（VM 基线引用自 #1053/验收规范，均在本机同环境复现；VM 未公布 `res 1024` 数据）：

| 对比项 | VM 基线（口径/数值） | 本 PR 结果（同口径/数值） | 可对比性/说明 |
|---|---|---|---|
| `citadel --res 512` | 3,145,728 tri → 56,572 簇 / 14 LOD / 2,978 页 / 36.85 MiB / 12.28 B per tri / 15.6 s | 3,145,728 tri → 56,572 簇 / 14 LOD / 2,978 页 / 36.85 MiB / 12.28 B per tri / 15.55 s | **直接可比**：同一工具链与命令，指标一致 |
| `citadel --res 256` | 786,432 tri → 14,115 簇 / 12 LOD / 767 页 / 9.28 MiB / 12.37 B per tri / 4.14 s | 786,432 tri → 14,115 簇 / 12 LOD / 767 页 / 9.28 MiB / 12.37 B per tri / 3.78 s | **直接可比** |
| `reliquary --res 512` | 262,144 tri → 4,706 簇 / 10 LOD / 270 页 / 3.22 MiB / 12.86 B per tri / 1.48 s | 262,144 tri → 4,706 簇 / 10 LOD / 270 页 / 3.22 MiB / 12.86 B per tri / 1.35 s | **直接可比**（耗时随主机负载小幅波动） |
| `citadel --res 1024`（10M+） | VM 未公布 | **12,582,912 tri → 226,443 簇 / 16 LOD / 11,708 页 / 147.05 MiB / 12.25 B per tri / 67.75 s / 峰值 1,435 MiB** | 新增 10M+ 规模证据；两次构建 sha256 一致 |
| 打包 VGS1 压缩比 | VM README：5 个 demo 世界合计 `579.5 MB .vgm → 234.95 MB .vgs`（40.5%） | `citadel_1024`：147.05 → 56.87 MiB VGS1（38.7%）；`citadel_512`：42.2% | **仅量级参考**：资产组合不同（VM 多资产/世界，我方单资产） |
| 贴图 WTX1 | VM README：42.92 MB JPEG → 20.95 MB AVIF 4:4:4（-51.2%，5 世界真实 PBR 贴图） | 合成夹具 52,891 B → 2,347 B（-95.6%） | **不可直接比较**：夹具为合成低熵图；仅证明 AVIF/WTX1 链跑通 |
| 打包器范围 | `pack-static.mjs`：整站 `dist/` + 5 世界 + 自动发现全部 `.vgm` 与贴图 + `_headers`/`report/` | `pack-static-min.mjs`：单资产 CLI + 可选贴图子集 + `manifest.json` | 差距映射 M2 #1060/#1063（全量世界贴图、多资产 WMT1、CI 批处理） |
| 场景三角形 107.48M/253.2M、787 FPS、几何池 36–56 MB | VM 运行时口径：5 世界有效三角形总数；GPU 耗时换算（AMD 8060S/RADV/1440×840）；页池预算 | 本 PR 仅离线指标，不含运行时帧率/显存 | **不在本任务范围**（运行时口径由 #1055/#1056 负责） |

- M1 已做对比：同参数离线资产指标（512/256/reliquary）+ 10M+ 新规模 + VGS1 压缩比量级 + 工具链/许可 + 格式字段布局。
- 留到 M2 的对比：VGS1/VMS1/WMT1/WTX1 真实世界压缩率、HTTP Range 分片与加载带宽、多资产世界包、CI 自动构建（#1059/#1060/#1063）。

## 9. 许可合规自检

- [x] 复用/改写文件清单与许可映射表：[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 的「使用范围（#1053 离线资产管线）」表逐文件列出；完整审计与归属见 [virtual-mesh-compliance.md](./virtual-mesh-compliance.md)。
- [x] `LICENSE-APACHE-2.0` 存在且与 VM 原件 sha256 一致：`c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`（11,357 B）。
- [x] `THIRD_PARTY_NOTICES.md` 已登记来源 URL、commit `563e2b04…`、署名、无版权头/无 NOTICE 的事实、使用范围与修改说明。
- [x] 复用/修改文件头均有修改声明（C++ 5 文件、`vgm-meta.mjs`、`compress-textures.py`、`pack-static-min.mjs`）。
- [x] 未复用 VM 运行时/世界素材/贴图；无第三方素材入库（`.vmesh2` 冒烟素材 Poly Haven `coastal_cliff_01` 为 CC0 1.0、只在工作区、不随仓库分发，credits 见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 与第 3 节）。
- [x] 商标检查 0 命中（仓库新增/修改文件不含受保护引擎名称）。
- [x] `node scripts/check-license-compliance.mjs` 通过（#1057 许可/声明/商标/路径/资产门禁，已挂 `prelint:ci`）；`node scripts/check-docs-links.mjs` 通过（新增文档与索引链接）。

## 10. 已知限制与遗留（映射 M2）

1. 打包只覆盖最小子集：`pack-static-min.mjs` 按单资产打包，`WMT1` 只包 1 个资产；未跑 VM 整站 `dist/`/`_headers`/`report/` 与 5 个 demo 世界的全量贴图（需下载 ~275 MB 资产与 42.92 MB 贴图）→ M2 #1060/#1063。
2. 贴图链仅用 3 张合成夹具验证 AVIF 4:4:4 / Cb-null / WTX1 封装，未验证真实世界 1K/2K PBR 贴图的质量与体积；WTX1 仅用 3 张合成夹具验证可选打包路径，不包含真实 PBR 贴图压缩/优化，完整贴图管线归 #1060 → M2 #1060。
3. M1 时 VMZ8 页的完整运行时解码器（`meshlet-decoder.ts`）与 `VMT3/VGS1` 运行时解析尚未移植到 TS；M2 #1060 Phase A 已补齐：新增 VGC1 压缩分片容器（`.vgc`）、离线编码器 `tools/vgm-offline/pack-vgc1.mjs`（复用本管线 `vgm-meta.mjs` 的 VMT3 并新增 VGS1 页编码/静态码本训练）与运行时解码器 `packages/virtual-mesh/src/format/{vgc-format,vgs1-decoder,vgc-decode}.ts`，`loadVirtualMeshAsset` 自动嗅探 `.vgc`；格式/分片契约、量化与测试见 [virtual-mesh-codec.md](./virtual-mesh-codec.md)。`.vgm` v3 原路径与 `pack-static-min.mjs` 最小静态打包保持不变；剩余边缘测试见 #1065。
4. `vgm-builder` 需 Linux/WSL 的 g++ C++20 + OpenMP 编译（Windows 原生未编译）；`.vmesh2` 为上游私有中间格式，非目标资产格式；OBJ 仅读取几何（不支持 MTL/贴图）。
5. 未实现 HTTP Range 分片、Worker 解码池、GPU 页池/淘汰/feedback、CI 全自动资产构建与多模型批处理 → #1059/#1063。
6. 大资产/日志不入库（`.gitignore`），复现者需按第 5 节命令在工作区现场生成；`citadel --res 1024` 需要约 70 s、~1.43 GiB 峰值内存与约 154 MiB 临时磁盘（按实测）。
