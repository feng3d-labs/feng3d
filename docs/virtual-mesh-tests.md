# 虚拟几何单元测试与边缘覆盖（M2 #1065 Phase A：M1 基线）

> 现状：✅ 已落地（Phase A：M1 格式/解码/页池/DAG/CPU 参考/indirect/测试基础设施与 CI 接入 + 合并 #1060 Phase A VGS1/rANS 编解码 + #1059 Phase A 流式/Range/Worker/页池/反馈/DAG/解包 8 文件 36 条 + **#1061 Phase A 画质进阶 19 条 CPU 参考/不变量/边界分支 + shaders.spec 扩至 7 条 + TSL `qualityShaderSupport.spec.ts` 5 条 + webgpu `readPixels.spec.ts` 6 条多字节回读回归** + **#1065 Phase B 新增 9 文件 64 条边界/集成/CLI 测试**，见 §10；**#1061 Phase B 新增 `qualityPhaseB.spec.ts` 21 条（阴影相机/偏置尺度不变、逐三角形剔除 CPU 参考/对比、移动端 15 项与 low/medium/high 档位、PBR 材质/贴图数据对象与 uniform 纯函数、Phase B 着色器断言）与 `shaders.spec.ts` 反射模块扩至 27 个**）；#1061 完整共享 feng3d 阴影图集/cubemap IBL/抗锯齿/Android 真机矩阵/10M+ 流式自动门禁随 Phase C 或 #1063 补齐。**#1065 Phase C 测试/覆盖补齐（2026-12-17，见 §14）**：新增 9 个测试文件 / 44 条（虚拟几何 4 文件 28 条 + 编辑器 4 文件 12 条 + 文档站脚本 4 条），并最小修复测试发现的 3 处生产边界缺陷；`virtual-mesh` 覆盖率 行 84.7 / 语句 82.8 / 分支 77.7 / 函数 88.7（文件 60/63），`editor` 行 31.4 / 语句 31.4 / 分支 29.3 / 函数 26.0；全量 483 files（479 passed + 4 skipped）/ 5176 passed + 5 skipped（5181）；`docs/CI.md` §1 与 §1.3 表已同步。**#1065 保持 OPEN**（剩余 Android/真机/跨机 GPU 矩阵等归 #1063/#1061C，见 §14.4）。
>
> 关联 issue：[feng3d-labs/feng3d#1065](https://github.com/feng3d-labs/feng3d/issues/1065)（M2 里程碑 #11）；分工：e2e 视觉基线、CI 资产构建、跨平台/跨 GPU/性能基准归 [#1063](https://github.com/feng3d-labs/feng3d/issues/1063)，本文件只列单元测试/不变量/边缘用例。
>
> 被测对象：M1 #1053 离线管线（`tools/vgm-builder`、`tools/vgm-offline`）、#1055 运行时（`packages/virtual-mesh`）、#1056 加载统计、#1075/#1076 测试资产与预览资产约定。
>
> **合并 #1060 Phase A（PR #1081，master `8683eb5c4` 之后）**：新增 `packages/virtual-mesh/test/vgc-codec.spec.ts`（13 条：VGC1 格式/往返/量化容差/分片 Range/截断损坏非法输入/运行时加载）与 `vgc-codec-bench.spec.ts`（仅在设置 `VM_CODEC_BENCH_INPUT` 时运行的基准采集，默认 skip）；VGC1 格式与分片契约见 [virtual-mesh-codec.md](./virtual-mesh-codec.md)。
>
> **#1059 Phase A（流式加载与页缓存最小闭环，合并后）**：新增 `packages/virtual-mesh/test/streaming*.spec.ts` **8 个文件 / 36 条**（Range 206/Content-Range/重试/取消/本地真实 Range server、slice 源缓存/合并/整包回退、Worker 解码池池化/取消/错误/主线程降级、GPU 页池/淘汰/feedback ring、页级 DAG 驻留、单页解包 bit-exact、feedback 着色器、Range+Worker+页池+反馈端到端集成/回退）；流式实现/服务端要求/可重复 demo 与量化见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md)。**#1065 Phase B（2026-12-17）**：本包新增 5 文件 47 条（`vgcEdge` / `streamingEdge` / `qualityEdge` / `assetEdge` / `importCli`），编辑器新增 2 文件 11 条、脚本比较器新增 1 文件 5 条、polyfill 新增 1 文件 1 条（`lazy.spec.ts`，消除覆盖率虚高误报）（详见 §10）。
>
> **#1060 Phase B（贴图压缩 VTC1 + 世界包 VWP1 + 元数据熵压缩 VMR3 + fuzz，2026-12-17；合并 master #1065 Phase B 后）**：新增 `test/vtc1.spec.ts`（5 条）、`test/vwp1.spec.ts`（5 条）、`test/vmr3-edge.spec.ts`（3 条，含 VGC1/VMR3/VTC1/VWP1 确定性模糊）、`test/pbr.spec.ts`（3 条：PBR WGSL/数据对象 + `uploadVtc1ToGpuTexture` 直传/回退/256B 行对齐/dispose 分支）与默认 skip 的 `test/assets-bench.spec.ts`；`test/vgc-codec.spec.ts` 由 13 条扩至 16 条（v1.0 兼容 sha、VMR3↔VMT3 bit-exact、VMR3 损坏/版本/尾随）；合并 master 的 #1065 Phase B 5 文件 47 条后本包当时为 **28 个常规测试文件 / 199 条通过 + 2 个默认 skip 基准 spec**（共 30 文件 / 199 passed + 2 skipped）；**计数勘误（#1063 Phase B，2026-12-17 实测）**：合并后续批次（#1062 Phase B、#1059 Phase B、#1061/#1093 Phase B 等）后当前为 **34 个测试文件（31 通过 / 3 默认 skip 基准）/ 236 条通过 + 3 skip（共 34 文件 / 239 条含 skip；含 #1093 `qualityPhaseB.spec.ts` 等 +21 条、`streamingPhaseB.spec.ts` 12 条 + 默认 skip `streamingPhaseBBench.spec.ts`）**，以 CI 为准（见 [CI.md](./CI.md) §1）；离线确定性 fuzz 脚本 `scripts/fuzz-virtual-mesh-codec.mjs`（300 次/seed 1060/0 failure）；格式/量化/AC 见 [virtual-mesh-world.md](./virtual-mesh-world.md) 与 [virtual-mesh-codec.md](./virtual-mesh-codec.md) §12。

## 1. 范围与非目标（Phase A）

**范围（本批已交付）**

- `.vgm` v3 格式往返与错误健壮：头/簇元数据/页目录/组 DAG + 组依赖的解析→序列化往返（逐字节一致），截断/非法 magic/版本/AABB/表越界/页头/越界索引/NaN 的可预期 `Error`；`decodeAllVmz8Pages` 的前置校验（偏移/长度/VMZ8 头字段/flags/流总长/解码尺寸上限/对齐）与损坏流测试。
- 离线簇 DAG 完整性 / 不变量：`tools/vgm-offline/verify-vgm-invariants.mjs`（无环、无悬空、根覆盖、叶子覆盖计数守恒、误差/包围体/LOD/页/组依赖单调与一致），对确定性夹具做正向 + 变异（负向）测试。
- 运行时选层/剔除/indirect 不变量：CPU 参考（`cullReference`）与纯函数（`verifySelection`、`buildIndirectDrawArgs`、桶常量/布局）覆盖父子不同时选、近细远粗阈值切换、4 桶 `firstVertex`/`baseVertex` 0/512/1024/1536、`firstInstance=0`、视锥/背面剔除、0.1×/1×/10× 尺度、空/退化/非法/极端输入。
- 小型确定性测试资产：10 个 `.vgm` 夹具（合计约 52 KB）+ 8 个源 OBJ + `manifest.json`（字节数/sha256/构建参数）+ 重新生成脚本 `tools/vgm-offline/build-test-fixtures.sh`（同参数双次构建逐字节比较）；大资产不入库。
- CI 接入：全部新测试位于 `packages/virtual-mesh/test/*.spec.ts`，被根 `vitest.config.ts` 的 `packages/*/test/**/*.spec.ts` 自动纳入 `npm run test:run` / `npm run test:coverage`（CI 质量门禁），无需新增 workflow；同步更新 `docs/CI.md` §1.3 覆盖率读数与 `scripts/coverage-floors-baseline.json` 的 `virtual-mesh` 地板。

**非目标（Phase B/C 或 #1063）**

- #1059 流式/页缓存（Range 206、Worker、页池淘汰/反馈、DAG residency）测试对象尚未实现。
- #1060 新增编解码格式（VGS1/rANS/VMT3/WMS1 等）的格式规范与编解码往返测试由 #1060 交付；本批未改离线打包器/未新增 codec 文件。
- #1061 Hi-Z 两阶段遮挡剔除、Visibility Buffer/8×8 tile 材质解析的 GPU 参考对比尚未实现。
- e2e 视觉基线、跨 GPU/浏览器/Windows D3D12 矩阵、性能基线/阈值归 #1063；GPU compute 回读集成验证沿用 M1 `packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs`（21 项 PASS 证据见 `docs/virtual-mesh-runtime.md` §5），本批 CI 不依赖 GPU。

## 2. 统一命令

```bash
# 1) 虚拟几何包全部单元测试（9 个常规测试文件 / 69 条通过 + 1 个默认 skip 基准 spec；CI 使用同一批测试 + 覆盖率）
npx vitest run packages/virtual-mesh
# 等价 npm script（本批新增）
npm run test:virtual-mesh

# 2) 全量单元测试/覆盖率门禁（CI 质量门禁同口径；含虚拟几何全部新测试）
npm run test:run
npm run test:coverage

# 3) 离线 DAG 不变量 / 夹具清单校验（纯 Node，零依赖）
node tools/vgm-offline/verify-vgm-invariants.mjs packages/virtual-mesh/test/fixtures/small_16.vgm
node tools/vgm-offline/verify-test-fixtures.mjs
# 或 npm run verify:vgm-fixtures

# 4) 重新生成小型确定性夹具（Linux / WSL2，需 g++ C++20 + OpenMP；脚本内置双次构建确定性断言）
bash tools/vgm-offline/build-test-fixtures.sh
```

## 3. 测试清单（合并后 9 个常规文件 / 69 条用例 + 1 个默认 skip 基准 spec；#1065 Phase A 新增 5 文件 / 41 条，#1060 Phase A 新增 1 文件 / 13 条 + 1 bench spec；#1059/#1061 Phase A 与 #1065 Phase B 增量见 §10 与下文各表）

| 文件 | 用例数 | 覆盖点 |
|---|---:|---|
| `packages/virtual-mesh/test/vgm.spec.ts`（M1 既有） | 6 | cube 解析/解码/页池/基线/CPU 参考/父子冲突/桶常量（保留） |
| `packages/virtual-mesh/test/shaders.spec.ts`（M1 既有） | 6 | TSL 生成 WGSL、反射、storage ≤8、finalize 4 桶参数文本、材质调试模式（保留） |
| `packages/virtual-mesh/test/runtimeLoad.spec.ts`（M1 #1056） | 3 | 默认 fetch 加载统计、`fetchAsset` 注入、HTTP 404（保留） |
| `packages/virtual-mesh/test/vgmFormat.spec.ts`（新增） | 11 | 头/簇/页/组字段逐项解析；`writeRawVgm(readRawVgm())` 逐字节往返 + 二次解析一致；簇位打包边界（page/childPage/groupId/lod/tri/vert）；`parseVgmHeader` 过短/magic/版本/AABB（NaN/Inf/min>max/零厚度 extent 钳制）；表越界/截断（簇表/页目录/组目录/组依赖/页数据）；页结构错误（VMZ8 magic/头过短/decodedByteSize/clusterCount/flags/簇范围/空页/maxPageBytes）；簇字段越界与 NaN；组目录/父组依赖/父组 id/组 lod；空资产拒绝（header-only、`empty.vgm`、0 簇/0 页/0 组）；桶映射/布局常量与边界（含负值、65535）；`buildIndirectDrawArgs` 20×u32 布局 + 与 finalize WGSL 常量一致 + 缓存复用 |
| `packages/virtual-mesh/test/decodeRobustness.spec.ts`（新增） | 9 | 多页解码确定性；页偏移/长度越界、VMZ8 头截断、magic 篡改；decodedByteSize/clusterCount/flags/流总长/未对齐/超 maxPageBytes/超 16 MiB 安全上限/零簇页/AABB 非法；损坏流数据不崩溃（返回预期长度或抛 `Error`）；页池簇结构体 80 B 布局、顶点/索引不越界、索引 < 簇 vertCount、AABB 量化容差；空/短载荷 mismatchCount 与缺页计数；空簇表（0 簇/0 页）页池/基线/CPU 参考/几何 logic；基线重建（三角形/顶点/索引/单位法线/顶点色/注册函数）；退化网格（全零面积/重复顶点）有限值与计数守恒 |
| `packages/virtual-mesh/test/builderFixtures.spec.ts`（新增） | 6 | 夹具 manifest + `verifyTestFixtures` 全通过；9 个有效夹具 `loadVirtualMeshAsset` 统计/sha256/计数/桶布局/基线/索引/AABB 容差/`onProgress` 阶段；极端尺度 1e-4 / 1e6；同夹具两次解码/页池/基线逐字节确定；空资产 `empty.vgm` 加载返回可预期错误；`fetchAsset` 注入抛错传播 |
| `packages/virtual-mesh/test/offlineInvariants.spec.ts`（新增） | 6 | 9 个有效夹具 `verify-vgm-invariants` 通过 + `verify-vgm.mjs` CLI 双重 RESULT=OK；`empty.vgm`/空/截断/伪随机字节结构化失败不抛异常；组 DAG 变异（2 节点环/自环/悬空父组/组依赖不一致/根组父组/根组 LOD）；根覆盖变异（根簇断开子组/叶簇非叶/非叶 LOD0）；误差/包围体单调变异（parentError < ownError、误差不一致、球不包含、球不相等、根哨兵/根球）；簇上限/叶覆盖/页引用/组引用/页目录簇区间变异 |
| `packages/virtual-mesh/test/selection.spec.ts`（新增） | 9 | 3 层 DAG 链：近/中/远与阈值切换（边界含 float32 半径说明）、阈值/距离扫描 LOD 非递减、父子恰选一层；剔除计数分解守恒；视锥（侧向/相交/关闭/远平面/相机后方）与平面单位法线；法线锥背面剔除（背面/朝向/禁用 cutoff=1.0/关闭/半径包住相机/高 cutoff）；0.1×/1×/10× 归一化相机选层一致；非法输入（负阈值、modelScale=0/负、projScale=0、NaN 阈值、1e-30/1e30 坐标）；`verifySelection`（通过/missing/extra/桶计数不匹配/父子冲突）；空表/多簇分桶连续布局/LOD ≥16 保护；场景纯数据默认值与调试模式映射 |
| `packages/virtual-mesh/test/vgc-codec.spec.ts`（#1060 Phase A 合并新增） | 13 | VGC1 契约/往返：cube.vgm（RAW 元数据无损）簇/组/页语义逐字段一致 + 根页/单页 API；citadel_128（VMT3 元数据）确定性/分项统计/离线全页 bit-exact、精确字段相等 + 簇球/误差量化容差断言（组球中心/半径/误差、cullSphere 保守不缩小）、运行时 200/200 页载荷与 `.vgm` VMZ8 解码逐字节一致 + 几何缓冲等价、`loadVirtualMeshAsset` 嗅探 `.vgc`；pagesPerSlice=1/3/4/200 分片与独立 Range 字节段解码/拼装；非 VGC1/截断/坏 magic/版本/flags/段偏移重叠/各段 CRC/页 CRC/slice 载荷截断/magic 篡改/码本非法等错误路径；配套默认 skip 的 `vgc-codec-bench.spec.ts`（基准采集，JSON/CSV/SVG 见 docs/benchmarks/1060-codec-bench.*） |
| `packages/virtual-mesh/test/streamingRange.spec.ts`（#1059 Phase A 新增） | 7 | Content-Range/Range 头/query 解析边界；HttpRangeSource 206 校验/200 整包回退/416/404/5xx 重试/取消/超时/query 模式；`parseVgcBootstrapHeader`/`parseVgcStreaming` 与整包 `parseVgc` 等价及截断/CRC 错误；真实本地 Range server 206/Content-Range/HEAD/首尾 slice/`?r=`/416/日志/路径穿越；`produce` 虚拟 `.vgc` 中间件；引导探测 fallback（非 VGC/200 整包/404）；pagesPerSlice=1/3/4 边界 |
| `packages/virtual-mesh/test/streamingSliceSource.spec.ts`（#1059 Phase A 新增） | 2 | slice 字节源 LRU 缓存命中/在途合并/`?r=` 确定性 URL/清缓存/禁用/上限跳过/非法索引；服务端 200 整包切 slice `fullFallbacks`；404 失败计数与不写缓存 |
| `packages/virtual-mesh/test/streamingWorkerPool.spec.ts`（#1059 Phase A 新增） | 6 | Worker 解码池并发解码 slice/root 与主线程解码 bit-exact（small_16 + citadel_128 50 slice）；排队/预取消/在途取消终止重建；error 消息/onerror 崩溃恢复；主线程降级（workerCount=0 / createWorker 抛错 / 禁止降级报错）；未初始化/释放/消息协议直测 |
| `packages/virtual-mesh/test/streamingPagePool.spec.ts`（#1059 Phase A 新增） | 6 | GPU 页池预算/槽位/参数校验与根页预算不足；安装/上传回调/复用/手动淘汰/复位/统计；feedback 命中/缺页/LRU 确定性/保护 pinned 与受保护页；`planAndEvict` 预算淘汰/需求保护/容量截断 deferred/紧急 LRU/budget-exhausted；feedback ring 编解码/截断/mock 异步回读/丢帧/页池闭环；解码页 LRU 缓存 |
| `packages/virtual-mesh/test/streamingDag.spec.ts`（#1059 Phase A 新增） | 4 | 页/组父子图对称/排序/无自环/根页无父页；父页闭包/根页可选/粗 LOD 排序/成环安全；`pageIdsOfSelection`/`planResidencyForSelection` 最小必要页/保守闭包/maxPages 截断/`selectMissingPages`；citadel_128 远近视角页数/多簇共享页去重/LOD 粗化 |
| `packages/virtual-mesh/test/streamingUnpack.spec.ts`（#1059 Phase A 新增） | 2 | `small_16` + `citadel_128` 逐页 `page-unpack` 拼装与整包 `buildGeometryBuffers` 逐字节一致（顶点/法线/索引/簇局部基址）；损坏/截断/全零载荷不崩溃、非法页号抛错 |
| `packages/virtual-mesh/test/streamingShaders.spec.ts`（#1059 Phase A 新增） | 4 | feedback clear/feedback WGSL 生成、storage ≤8、反射 entry/管线布局、4 桶 unroll/原子分配/pageId+1 写入/ringSize 参数化与 clamp/确定性 |
| `packages/virtual-mesh/test/streamingController.spec.ts`（#1059 Phase A 新增） | 5 | 真实 Range 206 server + 假 Worker 池 + 页池 + mock feedback ring + 解码缓存端到端闭环（载荷与整包解码 bit-exact）；视角需求切换 LRU 淘汰/解码缓存直装/Range 请求受控；预算不足 deferred/拒绝/未收敛不崩溃；503 重试/query 模式/CPU 反馈兜底/永久失败记录/取消/fallback/404；根页与主线程降级 |
| `packages/virtual-mesh/test/streamingPhaseB.spec.ts`（#1059 Phase B 新增） | 12 | 共享 4 KB arena best-fit/释放合并/碎片/越界/失败统计；共享页池跨资产预算/按真实页尺寸分块/引用计数多实例共享/LRU/`planAndEvict`/`budget-exhausted`/perAsset 统计/citadel_128 8 MB 量化（固定 129 槽 vs 共享 153 页、同页省 15.24%、LRU 命中 76.5%）；ghost bypass 合成 DAG + citadel_128 子页/闭包/成环/非法输入 + tracker 淘汰标 ghost/后代保持/回归清除/统计；feedback throttle fixed/adaptive/边界/idleBackoff/notifyActivity/reset/clamp；多资产多实例 DAG 多根/去重/共享引用/释放/ghost 旁路；VWP1 世界并发 Range 206+Content-Range/世界偏移映射/多资产并发取页 bit-exact/缓存/贴图 Range/query 模式；500 单资产错误隔离（其余继续/不隔离抛错）/200 整包/非 VWP1/404；预取消/cancelAsset 在途取消/dispose 幂等；控制器 ghost 统计 + adaptive 跳帧/有效间隔 |
| `packages/virtual-mesh/test/streamingPhaseBBench.spec.ts`（#1059 Phase B 基准，默认 skip） | 1 | 环境变量 `VM_STREAMING_PHASEB_BENCH_OUT` 触发：共享 4 KB 池 vs 固定槽位、ghost bypass 跳过祖先字节、feedback 降频模拟（fixed/adaptive/notifyActivity 回读次数/耗时/需求发现延迟）、world_demo 3 资产×2 实例 DAG 驻留去重 |
| `packages/virtual-mesh/test/quality.spec.ts`（#1061 Phase A 新增） | 19 | Hi-Z 金字塔 `ceil` 半缩/非 2 次幂/NaN 空像素/逐级保守 max；保守球遮挡（近平面/相机后方/偏置保护带/0.1×/1×/10× 与 0.25 m 小物体）/边界（非有限投影、侧向切线负 Z、离屏、远平面外、深度未超 Hi-Z）；两阶段遮挡+二次补洞（补洞 0 漏画 / 仍遮挡最终剔除 / 阶段一无效退化基线 / 30 组随机场景性质 0 漏画 / 基础剔除父门·自身细分·视锥·背部分支 / hiz 无效全补洞 / lod 越界直方图 / `verifyTwoPhaseSelection` 正负例含 missing·extra 样本上限·父子和阶段计数）；Visibility（visId 往返/非法/回绕、8×8 tile 空/部分/全覆盖/边界/打包字、软光栅+解析属性+空/边界 padding 清零+对比器正负例、空场景全 0、八面体法线含负 Z、材质槽 >1/0/undefined、越界 triIndex、相机后方、共线退化、零 visId、NDC 深度越界、遮挡顺序、极端退化基兜底）；尺度常量审计/相对最小距离不变量（含 1e-4 极小尺度）/尺度建议与 visId 非法输入/移动端评估（桌面/移动/流式降级/低 storage 上限/超 maxBufferSize warn/默认输入） |
| `packages/tsl/test/qualityShaderSupport.spec.ts`（#1061 Phase A 新增，TSL 包） | 5 | `fragment(..., { outputType:'u32' })` 标量整数输出与缺省 vec4 不回归；统一语句块栈（for 内 if、if 内 for 的 `let_` 作用域/缩进/引用顺序）；`usampler2D(..., { textureOnly:true })` 仅声明 `texture_2d<u32>` |
| `packages/webgpu/test/readPixels.spec.ts`（#1061 Phase A 新增，webgpu 包） | 6 | `readPixels` 多字节格式回归（真实 `readPixels()` + 最小 GPUDevice 替身）：r32uint 5×3、r32float 7×2、rgba32float 3×2、rg16uint 5×2、rgba8unorm 5×2、r8unorm 65×2（256B 行对齐、`0xa5` padding 哨兵）逐字节/元素精确断言；buffer size/usage、`copyTextureToBuffer` `bytesPerRow`/size/format、提交 1 次、`destroy()`；不支持/压缩格式报 `Unsupported texture format` |
| `packages/virtual-mesh/test/shaders.spec.ts`（#1061 Phase A 扩充 + Phase B 再扩） | 7 | 新增 Hi-Z `mip0/reduce`（storage buffer `array<f32>`）/phase2/updateOcclusionState/finalizeP1/vis vertex·fragment·depthVertex·classify·resolve·debug 生成断言、TSL fragment u32、全部 **27 模块** WGSL 反射与 storage ≤8（Phase B 新增 pbr/shadow/post/triCull：pbr.vertex=5 / pbrTri.vertex=5 / shadow.vertex=4 / post=0 / triCull.cull=7 / reset=1 / finalize=2 等） |
| `packages/virtual-mesh/test/qualityPhaseB.spec.ts`（#1061 Phase B 新增） | 21 | 阴影相机正交 AABB 映射/纹素归一化偏置 0.1×/1×/10× 不变/退化输入回退/`computeClusterSphereAabb`/`buildShadowUniformValues`；逐三角形剔除 CPU 参考（正面/背面/退化/微三角/近平面保守/容量溢出/多簇越界/NaN 投影/记录编解码/`parseTriCullStats`/`compareTriCullResults`/`buildTriCullUniformValues`）；移动端 15 项 Phase B 检查 + `recommendQualityProfile` low/medium/high + `selectTextureUploadPath`；PBR 材质/贴图数据对象（sRGB/linear、mipmap 开关、缺省 1×1 回退、材质参数/flags、`resolveVirtualMeshLighting`/`buildPbrUniformValues`/`buildPostUniformValues`/`summarizePbrTextureBytes`）与 `VirtualMeshScene` Phase B 字段默认；Phase B 着色器生成断言（GGX/PCF/环境/后处理/逐三角形剔除关键符号） |

## 4. 测试资产（小型确定性 `.vgm` + 源 OBJ + manifest）

所有 `.vgm` 夹具由 `tools/vgm-offline/build-test-fixtures.sh` 调用 `tools/vgm-builder`（C++20+OpenMP，Linux/WSL2 g++ 13.3）确定性生成：同参数连续两次构建逐字节一致后才落盘；`manifest.json` 记录字节数 / sha256 / 构建参数 / 计数。大资产（`citadel_1024` 147 MiB、`citadel_128` 2.36 MiB 等）不入库。

| 夹具 | 字节 | 源 / 构建参数 | 规模 | 用途 |
|---|---:|---|---|---|
| `cube.vgm` | 439 | `sources/cube.obj`（12 tri） | 1 簇 / 1 页 / 1 组 / 1 LOD | M1 既有最小夹具；由源 OBJ 重建与既有文件逐字节一致（sha256 `76d8adbb…`） |
| `small_16.vgm` | 36,631 | `--preset small --res 16` | 3072 tri / 49 簇 / 4 页 / 4 LOD / 7 组 / 9 条父组依赖 | 多页/多 LOD/多组 DAG 与运行时主夹具（sha256 `6250cf18…`） |
| `degenerate.vgm` | 390 | `sources/degenerate.obj` | 3 tri / 4 vert | 退化网格混合：1 有效三角 + 零面积共线三角 + 重复顶点三角 |
| `all_degenerate.vgm` | 378 | `sources/all_degenerate.obj` | 2 tri / 3 vert | 全退化（全零面积/重复顶点）仍产出结构合法资产 |
| `nonwatertight_plane.vgm` | 4,122 | `sources/open16.obj`（16×16 开放平面） | 512 tri / 6 簇 / 2 LOD / 2 组 | 非水密/开放边界（边界锁定） |
| `two_components.vgm` | 4,621 | `sources/two_planes.obj`（两块 12×12 平面） | 576 tri / 6 簇 / 2 LOD / 2 组 | 断开多组件 |
| `two_components_merge.vgm` | 4,621 | 同上 + `--merge-disconnected` | 同上 | `--merge-disconnected` 语义；当前 576-tri 夹具产出与默认逐字节相同（记录为已知边界） |
| `tiny_scale.vgm` | 440 | `sources/tiny_cube.obj`（坐标 ×1e-4） | 12 tri / 1 簇 | 极小尺度 AABB/量化/解码边界 |
| `huge_scale.vgm` | 441 | `sources/huge_cube.obj`（坐标 ×1e6） | 12 tri / 1 簇 | 极大尺度/浮点边界 |
| `empty.vgm` | 268 | `sources/empty.obj`（0 tri） | 0 簇 / 1 页 / 1 组 | 空 OBJ 产出；按 `verify-vgm` / 不变量口径为无效资产（manifest `expectValid: false`），用于空资产错误路径 |

- 源 OBJ 全部为本仓原创的极简合成几何（立方体/平面网格/退化三角形），不含第三方素材；总夹具体积约 52 KB。
- 重新生成：`bash tools/vgm-offline/build-test-fixtures.sh`（未设置 `VGM_BUILDER` 时若仓内无 `tools/vgm-builder/vgm-builder` 则编译到临时目录，不在仓库内留下二进制产物；可用 `VGM_BUILDER=/path/to/vgm-builder` 复用已编译构建器）。脚本末尾调用 `verify-test-fixtures.mjs` 核对 manifest 与不变量；构建器算法变化导致 sha256 变化时测试会提示更新 manifest。
- **本机实测确定性**：`build-test-fixtures.sh` 在 WSL2 Ubuntu 24.04 / g++ 13.3.0 下运行，10 个夹具全部双次构建逐字节一致；`sources/cube.obj` 重产出与 M1 既有 `cube.vgm` 逐字节一致（sha256 `76d8adbb…`）；`small_16.vgm` sha256 `6250cf18…`。
- **更大资产本地抽查（不入库）**：对 M1 `citadel --res 128`（本地副本 `<本地路径>/citadel_128.vgm`，2,470,327 B，sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`；不随仓库分发）运行 `verify-vgm.mjs` 与 `verify-vgm-invariants.mjs` 均 `RESULT=OK`：3,520 簇 / 200 页 / 405 组 / 905 条父组依赖 / 10 LOD（maxLod=9）/ 196,608 源三角 / 叶簇 1,660、叶三角合计 196,608 / DAG 三角合计 392,182 / 最大簇 128 tri、127 vert / 最大页解码 16,380 B / LOD 分布 `[1660,922,464,241,121,60,30,14,7,1]`；与 `docs/virtual-mesh-offline-pipeline.md` §7.1 的 sha256 一致。

## 5. 离线 DAG 不变量校验器

`tools/vgm-offline/verify-vgm-invariants.mjs`（纯 Node，零依赖；可 import 也可 CLI）：

```bash
node tools/vgm-offline/verify-vgm-invariants.mjs <asset.vgm> [more.vgm ...]
# 退出码 0 = RESULT=OK，1 = RESULT=FAIL，2 = 用法/读取错误
```

与 `verify-vgm.mjs`（结构布局/字节校验）互补，本脚本检查图与不变量：

1. 簇上限：`triCount ∈ [1,128]`、`vertCount ∈ [1,256]`、`lod ≤ maxLodLevel`、误差/球有限且范围合法；叶簇 `lod=0`、`ownError=-1`、`childPageId=0xffff`。
2. 簇 DAG 引用：`groupId`/`childGroupId`/`parentGroupId`/`pageId`/`childPageId` 合法；父组图无自环/无环（三色 DFS）；无悬空父组/子组；所有已用组与簇从根组沿 `childGroupId` 可达；每个非根已用组至少被一个父簇引用；根组父组数 0、pageId 0、lod=maxLod、有簇；根簇 `parentError ≥ 1e29` 且 `parentSphere == cullSphere`。
3. LOD / 误差 / 包围体单调：父簇 `ownError` 严格大于子簇 `ownError` 且等于子簇 `parentError`；父簇 `ownSphere == 子簇 parentSphere`；`ownSphere`/`parentSphere` 逐级包住 `cullSphere` 且非根簇 `parentSphere` 包住 `ownSphere`；父组 LOD = 子组 LOD + 1。
4. 页引用与组依赖一致：页目录簇区间不重叠、覆盖全部簇、`cluster.pageId` 与页区间一致、非根页 LOD 等于该页簇 LOD；`childPageId == 子组 pageId == 子组各簇 pageId`；组的父组依赖集合与“引用该组的父簇所在组集合”完全一致；根页 0 LOD = maxLod。
5. 覆盖守恒：`sum(叶簇 triCount) == sourceTriangleCount`；`sum(全部簇 triCount) == totalDagTriangles`；`sum(page.clusterCount) == totalClusters`；空资产（0 簇/0 源三角）报无效。
6. 结构兜底：表偏移/范围、页数据范围、VMZ8 magic/头字段/流总长、簇表 NaN/Inf 等；错误带稳定代码前缀（`DAG_CYCLE` / `MONOTONIC_ERROR` / `MONOTONIC_BOUNDS` / `PAGE_CHILD` / `GROUP_DEPS_MISMATCH` / `COVERAGE_LEAF_TRIS` 等）。

**变异测试自证**：`offlineInvariants.spec.ts` 在 `small_16.vgm` 上构造 16 类损坏（组环/自环/悬空父组/组依赖不一致/根组异常/根簇断开/叶 LOD/非叶 LOD0/parentError<ownError/误差不一致/球不包含/球不相等/根哨兵/根球/簇上限/叶覆盖/页引用/组引用/页目录区间），逐类断言对应错误码命中——防止校验器“恒真”。

**已知边界**：`.vgm` v3 不保存“源三角形 → 叶簇”的逐三角形映射，因此“所有源三角形至少出现在一个 LOD 叶簇中”以叶簇三角形计数守恒 + 页/簇索引/拓扑边界校验表达；逐源三角形身份无法仅凭格式断言（`vgm-builder` 未改）。确定性不在单文件内判断，由夹具双次构建与 manifest sha256 承担。

## 6. 边界用例清单（对应 #1065 范围/AC）

| 边界项 | 覆盖用例 / 证据 | 状态 / 限制 |
|---|---|---|
| 退化网格（零面积、重复顶点、共线/共面） | `degenerate.vgm` / `all_degenerate.vgm`：构建器构建 + 不变量校验 + 解码/页池/基线有限值与计数守恒（`decodeRobustness.spec.ts`、`offlineInvariants.spec.ts`、`builderFixtures.spec.ts`） | ✅ 已覆盖；拓扑简化质量不在 Phase A 范围 |
| 非水密 / 开放边界 | `nonwatertight_plane.vgm`（16×16 开放平面 512 tri）不变量/加载/解码 | ✅ 已覆盖；水密锁定的逐顶点验证格式不保存，仅以构建器输出结构合法 + M1 算法未改说明 |
| 多组件 / 断开网格 / `--merge-disconnected` | `two_components.vgm`、`two_components_merge.vgm`：均构建通过、不变量通过、两者逐字节一致 | ✅ 已覆盖小规模（576 tri）；该夹具上 `--merge-disconnected` 未产生差异（两独立组件未跨组件合并），大规模跨组件合并行为留 #1063 资产链路/后续夹具 |
| 超大模型（10M+、页数/索引溢出与分块） | M1 文档 `citadel_1024` 证据（12,582,912 tri / 226,443 簇 / 11,708 页 / sha256 `a3c73822…`）保留为基线；本批本地抽查 `citadel_128`（196,608 tri / 3,520 簇 / 200 页）不变量与 `verify-vgm` 双 OK | 🔶 不入库/不在单测直接构建 10M+（时间与内存约束）；页数 16-bit 上限等溢出路径由构建器负责，未在 Phase A 构造 65,535 页资产 |
| 小物体 / 极端尺度 0.1×/1×/10× | `selection.spec.ts` 尺度归一化（0.1/1/10 选层完全一致）+ 负/零尺度；`tiny_scale.vgm`（1e-4）与 `huge_scale.vgm`（1e6）量化/AABB/解码 | ✅ 已覆盖 CPU 参考与资产边界；真实小物体对阴影/GTAO 等常量属 #1061 |
| 空场景 / 空资产 | `empty.vgm`（构建器空 OBJ 产出）与 header-only / 0 簇 / 0 页 / 0 组 | ✅ `parseVgm`/`loadVirtualMeshAsset` 抛可预期 `Error`（不崩溃）；空簇表直接调用页池/基线/CPU 参考/几何 logic 返回零值（`decodeRobustness.spec.ts`） |
| 非法输入（截断/损坏/错误参数/负值） | `vgmFormat.spec.ts`（头/表/页/簇/组/空资产 20+ 错误分支）；`decodeRobustness.spec.ts`（解码前置校验 + 损坏流不崩溃）；`selection.spec.ts`（负阈值、负/零尺度、projScale=0、NaN 阈值） | ✅ 已覆盖；`.vgm` v3 无内容校验和，结构头合法但流位翻转可能静默产生错误几何（仅保证不崩溃/不越界），文档化为已知限制 |
| 浮点精度与边界值（极小/极大坐标、法线归一化） | 1e-30/1e30 坐标、零半径、NaN/Inf AABB、零厚度 AABB extent 钳制；基线单位法线；float32 球半径边界说明 | ✅ 已覆盖；0.1/1/10 尺度与 VM issue #9 常量缩放风险留 #1061 |
| 多材质 / 多资产 | 单个 `.vgm` 资产内无材质段；多资产打包（WMT1）/PBR 贴图属 #1060/#1061 | ⬜ 未覆盖（Phase A 非目标；记录于缺口清单） |
| 编解码往返（`.vgm` v3 / VMZ8 / VGC1 VGS1+rANS） | 元数据解析→序列化逐字节往返（cube/small_16/nonwatertight_plane/two_components）；VMZ8 解码确定性；#1060 Phase A（合并后）：`vgc-codec.spec.ts` 覆盖 VGC1 编码→运行时解码往返（页载荷与 `.vgm` 逐字节一致）、VMT3/RAW 元数据还原与量化容差、分片 Range 独立解码、错误输入 | ✅ `.vgm` 元数据往返与解码健壮已覆盖；VGC1（VGS1/rANS + VMT3/RAW）往返/分片/错误已由 #1060 Phase A 交付并补测；贴图 WTX1/WMT1/多资产属 #1060 Phase B（本批未改 `meshlet-decoder.ts`） |
| 流式/页缓存 | Range 206 / Worker / arena 淘汰 / feedback / DAG residency | ✅ #1059 Phase A 已实现并覆盖（8 文件 36 条：Range/Content-Range/重试/取消、Worker 池/取消/错误/降级、页池/淘汰/feedback ring、DAG 驻留、页解包 bit-exact、真实 server+service 集成）；多资产/10M+ 边缘与 `VirtualMeshStreamingSetup` GPU 路径（由浏览器 demo 验收 28/28 覆盖）留 Phase B |
| compute 选层/剔除与 Hi-Z | CPU 参考/父子互斥/4 桶 indirect/阈值切换/视锥/背面已覆盖；GPU 回读一致性沿用 M1 `virtualMeshVerify.mjs`（21 项 PASS）；Hi-Z 两阶段 | 🔶 单测覆盖 CPU/纯函数与 finalize 文本常量；GPU 回读非 Phase A CI 内容；Hi-Z 待 #1061 实现后补（Phase C） |
| Visibility Buffer / 材质解析 | 8×8 tile / r32uint / 延迟材质 | ⬜ 待 #1061 实现后补（Phase C） |

## 7. 覆盖缺口与原因

| 缺口 | 原因 / 现状 | 后续 |
|---|---|---|
| `VirtualMeshRuntime.ts` 的 `createVirtualMeshRuntime` 及 GPU 数据对象/绑定/pass 构建（约 16% 行，仅 `loadVirtualMeshAsset` 等 CPU 路径覆盖） | 依赖真实 WebGPU device + feng3d `View` 生命周期；单元测试无 GPU/View 夹具。M1 由浏览器验证脚本覆盖（`virtualMeshVerify.mjs` 21 项）；#1059 流式分支由 `scripts/virtual-mesh-streaming-demo.mjs`（28 项）覆盖 | #1063 e2e/无头 WebGPU 集成或 #1065 Phase B mock 设备抽象（需避免大改架构） |
| `logic/VirtualMeshStreamingSetup.ts`（GPU 页池 arena/feedback pass 装配，0% Node 覆盖）与 `streaming/decode-worker.ts`（Worker 入口，0% Node 覆盖） | 依赖真实 WebGPU device/View 与 Worker 全局环境；Node 单测覆盖其可注入纯逻辑（`streaming-page-pool`/`feedback-ring`/`feedback.ts`/`range-source`/`slice-source`/`worker-decode-pool`/`dag-residency`/`page-unpack`/`streaming-controller`），真实路径由 headless Chrome 验收（Worker 真实 Web Worker、GPU feedback compute、`webgpu.readBuffer` 回读、arena 上传）覆盖 | #1065 Phase B mock device / #1063 e2e |
| `meshlet-decoder.ts` 约 66% 行 / 53% 分支（复用 Apache-2.0 解码器，未改动） | 位打包/Edgebreaker/UV/pos15 的异常组合分支需要带 UV/pos15 夹具与合成流；本批夹具无 UV | #1060 格式/编解码测试共用夹具补齐（按复用许可约束只补测试不改算法） |
| `page-pool.ts` 约 98.5% 行（残留 UV 跳过/索引越界不匹配分支） | 夹具均无 UV；`v0 >= nv` 越界分支需损坏流命中 | 随 #1060/#1061 UV/流式页/新解码器补测 |
| `shaders/tsl/atomic.ts` 约 68% 行、`material.ts` 100% 行但仅生成期执行 | TSL 生成分支覆盖；shader 运行时行为无法在 Node 单测执行 | #1061/#1063 GPU 渲染与调试视图验证 |
| 源三角形逐身份覆盖 | `.vgm` v3 不保存源三角→叶簇映射 | 若后续格式需要，随 #1060 格式扩展或构建器校验模式 |
| 10M+ 资产 / 65,535 页上限 / 大规模多组件 `--merge-disconnected` | 大资产不入库、单测时间/内存约束；M1 已有 `citadel_1024` 实测证据；`citadel_128` 本地抽查通过 | #1063 CI 小资产链路 + 既有大资产报告 |
| 新 codec（VGS1/rANS/VMT3/WMT1/WTX1）与流式页测试 | VGC1/VGS1/VMT3 运行时编解码已随 #1060 Phase A 合并在 `vgc-codec.spec.ts` 覆盖（13 条 + 默认 skip 基准 spec）；#1059 Phase A 流式/Range/Worker/页池/反馈/DAG/解包已由 `streaming*.spec.ts`（8 文件 36 条）覆盖；贴图/WTX1/WMT1/多资产与世界包流式（跨资产共享 arena/ghost bypass/10M+）尚未实现 | #1060 Phase B（贴图/多资产）与 #1059 Phase B；随实现补 Phase B/C 测试 |
| Hi-Z / Visibility Buffer / 材质解析 | 对象尚未实现 | #1061 实现后进入 #1065 Phase C |
| 无头 Chrome WebGPU 集成脚本 | Phase A 采用 CPU 参考 + 纯函数/finalize 文本断言 + 夹具边界；GPU 回读沿用 M1 脚本与 #1063 e2e；#1059 新增 `scripts/virtual-mesh-streaming-demo.mjs`（自动起 Vite dev server + headless Chrome，28 项流式验收/截图/量化，未新增 CI 浏览器 job） | #1063 统一 e2e / 跨 GPU/浏览器矩阵 |

## 8. CI 接入与门禁

- **测试命令**：`npx vitest run packages/virtual-mesh`（或 `npm run test:virtual-mesh`）本地全通过（**#1061 Phase B + #1059 Phase B 合并后 31 个测试文件通过 / 236 条通过 + 3 个默认 skip 基准 spec**（共 34 文件 / 239 条）；含 #1059 Phase A 8 文件 36 条 + Phase B `streamingPhaseB.spec.ts` 12 条 + 默认 skip `streamingPhaseBBench.spec.ts`、#1090 `phaseBComponent.spec.ts` 3 条、#1065 Phase B 5 文件 47 条、#1061 Phase A `quality.spec.ts` 19 条、#1061 Phase B `qualityPhaseB.spec.ts` 21 条 + `shaders.spec.ts` 7 条（27 模块）等；编辑器与比较器新测试见 §10）；CI 质量门禁 `npm run test:coverage` 自动包含 `packages/*/test/**/*.spec.ts` 与 `scripts/test/**/*.spec.ts`，新增 spec 无需改 `vitest.config.ts` 或 workflow。
- **覆盖率读数**：本批（#1065 Phase A）当时 `virtual-mesh` 行 66.2 → **73.2**（语句 70.0 / 分支 62.3 / 函数 75.8；文件 12/13；测试 15 → 56；全量 422 files / 4809 passed / 1 skipped；全局 65.23 / 55.45 / 59.90 / 66.14）。合并 #1060 Phase A 后：`virtual-mesh` 行 **79.6** / 文件 **15/16** / 语句 **74.6** / 分支 **65.6** / 函数 **80.4**；本包 **9 个常规测试文件 / 69 条通过 + 1 个默认 skip 基准 spec**；全量测试 424 files / 4,822 passed + 2 skipped；全局 **65.69 / 55.79 / 60.03 / 66.72**。**#1059 Phase A 合并后（本机 `vitest run --coverage` 实测，见 `docs/CI.md` §1.3）**：`virtual-mesh` 文件 **28/32**（未覆盖：`index.ts` barrel、纯类型 `data/VirtualMeshStreaming.ts`、GPU 装配 `logic/VirtualMeshStreamingSetup.ts`、Worker 入口 `streaming/decode-worker.ts`）、语句 **75.13** / 分支 **67.05** / 函数 **82.11** / 行 **78.88**；本包 **17 个常规测试文件 / 105 条通过 + 1 个默认 skip 基准 spec**；全量测试 **431 files（430 passed + 1 skipped + 1 基准 skipped）/ 4,858 passed + 2 skipped**；全局 **66.11 / 56.38 / 60.58 / 67.16**（语句/分支/函数/行），全局阈值 `52/42/45/52` 未变。**#1061 Phase A 后（本机 `vitest run --coverage`，排除 Windows 临时目录 EBUSY 的无关 `gateExitCodesRoster.spec.ts`，该 spec 23 条单跑通过；CI 为 Linux 全量）**：`virtual-mesh` 文件 **36/40**、语句 **75.78** / 分支 **67.14** / 函数 **84.06** / 行 **78.73**（通过既有按包地板门槛，不改地板基线）；本包 **18 个常规测试文件 / 125 条通过 + 1 个基准 spec skipped**；`tsl` 文件 **96/113**、行 **75.0**；全局读数 **66.45 / 56.57 / 61.03 / 67.48**（语句/分支/函数/行）；`check-coverage-inflation` 通过；`docs/CI.md` §1.3 表已同步实测；测试总览见 [virtual-mesh-quality.md](./virtual-mesh-quality.md) §9。
- **地板/基线**：`scripts/coverage-floors-baseline.json` 按 #1065 Phase A 实测仅上调 `virtual-mesh` 四项地板（语句 70.05 / 分支 62.28 / 75.81 / 73.16）；合并 #1060 Phase A 后实测高于地板保持不变；**#1059 Phase A 按本机实测再次仅上调 `virtual-mesh` 四项地板（语句 75.13 / 分支 67.05 / 函数 82.11 / 行 78.88），其它包地板未动（history 记录理由）**；`scripts/coverage-inflation-baseline.json` 不变（仍 5 个 `function-count-only` 冻结，`check-coverage-inflation` 通过）；`scripts/coverage-by-package.mjs --check` 与 `docs/CI.md` §1.3 表/全局基线表已按合并后实测同步。
- **#1061 Phase B 覆盖率实测（合并 master #1091 后本机全量 `vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts`，该无关 spec 在 Windows 并行时临时目录清理 EBUSY；CI 为 Linux 全量）**：`virtual-mesh` 文件 **57/60**、语句 **80.6** / 分支 **74.7** / 函数 **87.6** / 行 **83.0**（均 ≥ 既有按包地板 80.34/74.64/87.38/82.96 减 0.2 容差，未下调基线）；新增纯函数模块 `quality/shadow.ts`、`quality/tri-cull.ts`、着色器构造模块与 `mobile-compat.ts` 扩展均由 `qualityPhaseB.spec.ts` 直接覆盖（并补 `transformLoadedVirtualMeshAsset` 每实例变换/世界包默认 fetch 分支测试以覆盖新增实例化路径）；runtime 的 GPU 路径由 headless 验收脚本 `virtualMeshQualityPhaseBVerify.mjs`（20/20）覆盖。
- **同步文档**：`docs/CI.md` §1.3 读数与注记、`packages/virtual-mesh/README.md`、`docs/virtual-mesh-streaming.md`、`docs/virtual-mesh-runtime.md` 测试行、`docs/virtual-mesh-codec.md` §4.2 落地说明、`docs/virtual-mesh-offline-pipeline.md` 离线校验脚本说明、`docs/README.md` 索引、`docs/virtual-mesh-quality.md` §16–§21。
- **与 #1063 分工**：本批交付 Node/CPU 单测与真实本地 Range server 集成测试 + `scripts/virtual-mesh-streaming-demo.mjs` 的可重复验收（截图/量化/28 项检查）；CI 资产构建链路、跨 GPU/浏览器矩阵、性能阈值回归与 e2e 视觉基线仍由 #1063 接入同一批测试资产与脚本。
- **已知环境注意**：Windows 本机全量并行跑 `scripts/test/gateExitCodesRoster.spec.ts` 时，`check-examples-imports.mjs` 的临时目录清理偶发 `EBUSY`（测试自带 50×200ms 重试；该用例与虚拟几何改动无关，Linux CI 不受影响）；本批全量覆盖率运行（431 files / 4,858 passed + 2 skipped）所有测试文件通过（无排除）；`vitest run --coverage` 在本机 Windows 上回报退出码 1（所有测试通过、覆盖率四项高于全局阈值、`coverage-by-package-floors` / `check-coverage-inflation` 手工复核均通过），疑为自定义 coverage provider 与 Windows 退出码的既有环境行为，CI（Linux）以实际 run 为准；#1059 流式 demo 需本机 Chrome + 可创建子进程（headless，无弹窗）。

## 9. 许可与来源

- 本批新增测试/辅助脚本/不变量校验脚本/文档与夹具源 OBJ 均为 feng3d 原创（MIT）；夹具由仓内 `tools/vgm-builder`（含 Apache-2.0 声明，见 `THIRD_PARTY_NOTICES.md`）生成，源几何为自写合成 OBJ，无第三方素材/大资产入库。
- 未修改 `packages/virtual-mesh/src/format/meshlet-decoder.ts`（Apache-2.0 复用文件）与 `tools/vgm-builder/` 核心算法；生产代码改动仅限 M1 自有文件 `vgm-format.ts`（解析健壮性）、`decode-pages.ts`（解码前置校验）与 `VirtualMeshCpuReference.ts`（纯函数 `buildIndirectDrawArgs`）。
- #1059 Phase A 新增的流式实现（`src/streaming/*`、`src/GPU/{streaming-page-pool,page-unpack}.ts`、`src/shaders/tsl/feedback.ts`、`src/logic/VirtualMeshStreamingSetup.ts`）、Range 服务/验收脚本/测试/文档/基准数据均为 feng3d 原创（MIT），未复制 VM 参考代码；`vgc-codec.mjs`/`vgm-meta.mjs` 为 #1060 既有脚本仅移除首行 shebang（供 Vite 配置按需编码引入，不改变编码结果）；测试夹具复用入库 `citadel_128.vgm` 与 `small_16.vgm`/`cube.vgm`，无新增二进制资产入库。

## 10. #1065 Phase B（VGC1/流式/画质/编辑器/CI 比较器边界，2026-12-17）

> 范围：覆盖 Phase A 已合并模块（#1060 VGC1、#1059 流式/页缓存、#1061 Hi-Z/Visibility Buffer、#1062 编辑器集成、#1063 基准比较器）与既有缺口；不重复既有 69+ 条用例、不新增依赖/二进制资产、不实现新功能。全部为 Node/CPU/可控 mock 测试（无真实网络、无真实 GPU 依赖），可经根 `vitest run` / `npm run test:coverage` 在 CI 直接运行。另含 1 条 `packages/polyfill/test/lazy.spec.ts` 以消除覆盖率虚高判据在 CI Linux worker 分布下对 `polyfill/src/Types.ts` 的误报。

### 10.1 新增测试文件 / 用例数 / 覆盖点（9 文件 / 64 条）

| 文件 | 用例 | 覆盖点 |
|---|---:|---|
| `packages/virtual-mesh/test/vgcEdge.spec.ts` | 14 | small_16（多页非根/VMT3）编码往返/逐字节确定性/分片与 `decodeVgcSlice`/`decodeVgcPage`/`parseVgcStreaming` 等价；`encodeVgc1` 非法输入与进度回调；`parseVgcBootstrapHeader` 过短/总长非法/VMZ8 标志/pagesPerSlice；`parseVgc` 页表/physOrder/目录/合计/切片目录与切片头 7 字段错误（刷新 CRC 后仍拒）；RAW_PREFIX（cube）与 VMT3（small_16）元数据损坏/截断/一致性/组依赖/簇 LOD 超限；`decodeVgcRootPage`/`decodeVgcSliceRange`/`decodeVgcPage`/`decodeVgcSlice`/`decodeAllVgcPages` 越界/CRC/头字段/载荷 CRC/码本错误；VGS1 合成最小码本（0 码本/全长度截断扫描/频次和/非法参数）与构造记录（空记录/越界/截断/uvarint 过长/流总长/空符号流载荷/rANS4/1 载荷越界/缺流 LUT/单符号解码/终态不匹配）；`pack-vgc1.mjs`、`verify-vgc.mjs` CLI（帮助/缺参/缺文件/合法/`--verify`/`--decode --vgm` bit-exact/损坏/`--manifest`/`--stats`） |
| `packages/virtual-mesh/test/streamingEdge.spec.ts` | 18 | 控制器：CPU 兜底需求过滤/空需求/抛错/释放幂等；反馈回读失败与空读→CPU 兜底、未到期不兜底；`onFrameRendered` 间隔节流/微任务触发/无输入不触发；`pumpOnce` 并发合并在途与 `pendingFrameTrigger`/按 slice 分组；取消（AbortError）与失败记录/恢复；`cacheFastInstalls`；init 幂等/根页安装失败/收敛超时与迭代上限；页缓存 LRU/替换/条目上限/禁用/超大跳过；页池 reset 淘汰常驻/非法 pageId/反馈过滤/命中率/LRU tie-break；切片源 LRU 淘汰/单 slice 超限不缓存/整包回退长度校验与成功/失败清理；Range 源解析边界/预取消/超时/重试回调与 backoff/网络重试/非法参数；`probeVgcHeader`/`bootstrapVgcStreaming` 200 整包与第二阶段 200 降级/截断/非法 Content-Range；Worker 可控端口：`postMessage` 抛错→重建、初始化 `onerror` 允许降级/严格失败/空消息、在途取消旧端口迟到响应忽略、重复 `initAsset` 终止旧 Worker、Node 无 Worker 默认主线程、未初始化根页拒绝；页级 DAG 驻留闭包/预算截断/`inFlight` 排除/越界选择；loader mock Range fetch：进度阶段/非法页过滤去重/解码缓存命中/取消/空请求/释放、非 VGC/两阶段 200/404 分支 |
| `packages/virtual-mesh/test/qualityEdge.spec.ts` | 7 | Hi-Z 金字塔尺寸钳制/短深度缓冲按空深度/NaN/Inf/0 尺寸；无效金字塔/大半径/0 半径/NaN/负半径/相机后方/远平面外/偏置与保护带/非有限投影；两阶段 4 桶边界（1/48/49/84/85/112/113/128）连续布局与可见三角形守恒/补洞高 bit 掩码/阶段组合/空簇表；`compareResolvedAttributes` 长度不一致/零像素约束/容差边界/最大绝对差；`rasterizeVisibilityReference` 空场景/非法 visId 跳过/相机后方/共线/0 尺寸钳制与空解析；移动端评估 fail/warn/pass 汇总与超 `maxBufferSize` 分支 |
| `packages/virtual-mesh/test/assetEdge.spec.ts` | 4 | `validateVirtualMeshAsset` 类型/URL/各数值字段/哈希非法分支与 `createVirtualMeshAsset` 字段透传；格式嗅探/展示名/路径归一化（反斜杠/越根/根路径）与 URL 解析（data/query/反斜杠/无斜杠基准/非法基准/空基准）；组件脏数据补默认（null asset/geometry/material、缺失 `__type__`）与场景映射容错；Logic 基座成员委托（component/entity/可见性/光源/包围盒/`isLoaded`/局部与世界射线相交/`beforeRender`/`baseBeforeRender`/`update`/响应式派生/序列化往返/dispose） |
| `packages/virtual-mesh/test/importCli.spec.ts` | 4 | `tools/vgm-offline/virtual-mesh-import.mjs`：`.vgm`/`.vgc` 导入与描述字段/sha256/文件清单、`--pack`/`--name`/`--asset-url`/`--json`/`--help`、非法名/缺参/未知位置参数/缺文件/过短/非法 magic/版本/损坏 VGC1；verify 通过（描述目录/`--base-dir`/URL query）与缺描述/坏 JSON/结构非法/缺资产/sourceBytes/sha256/format/各计数不一致/资产头损坏；export 复制与重写 URL/显式 `--src`/无资产可复制/缺参/缺文件/坏 JSON/结构非法/非法名 |
| `packages/editor/test/virtualMeshPreviewIntegration.spec.ts` | 5 | mock WebGPU/runtime 的预览控制器：共享编辑器设备复用、加载与取景、实时参数（派生场景 revision）、重载参数 streaming 选项透传、回退现有网格渲染与重新启用、轨道/视角/自动旋转、画布尺寸同步、帧提交与统计回读/失败记录/成功后清除、设备 `uncapturederror` 上限 20、提交抛错记录、共享设备不销毁与释放幂等；自建设备销毁归属/初始化失败 nowebgpu；运行时失败回退与 `loadRenderer` 透传；空资产与 `waitForConverged`（流式/非流式/无 runtime/rAF 路径）；并发加载代数取消旧 runtime 释放；无设备/deviceLost 分支 |
| `packages/editor/test/virtualMeshView.spec.ts` | 6 | `useVirtualMeshPanel` 组合式逻辑：onMounted 清单成功/失败/非 OK/非数组/空数组、`vmAsset`/`vm-nowebgpu` 查询参数、画布尺寸与 5 类事件监听、`window.__vmEditor` 调试 API（快照/加载/参数/workerCount/开关/调试视图/视角/轨道/请求渲染/收敛/runtime/设备/面板状态）、快照同步 computed、卸载清理与快照失效；本地文件选择（blob/反馈/失败/无文件/无控制器）；`mountToScene` 空地址/替换已有组件/追加/无选中新建/无场景报错；选中联动参数同步与 `loadRenderer` 去重/清理/缺失 workerCount；画布交互拖拽旋转/右键与 Shift 平移/滚轮/右键菜单/视角预设；`canMount`/`reload`/无 canvas 分支 |
| `scripts/test/virtualMeshBenchThresholdsEdge.spec.ts` | 5 | `evaluateMetricThreshold` 公式两支/上限边界/基线 0；`validateBaseline` 结构缺项/类型/正数约束/环境/硬门禁常量/policy 中文/perf 条目/参考读数脱节/非数字；`compareMeasured` 非法实测与基线、15 类硬门禁失败、亮像素达标、性能缺失/上限相等/超限 ratio/limit；软件/跨环境（platform/adapterInfo/browser.version）SKIP 与 `--enforce-perf`、NaN 指标；CLI `--help`/未知参数/缺值/缺文件/坏 JSON/基线非法/check-baseline/比较通过/`--json` 输出/失败退出 1/软件 SKIP/跨环境 enforce 失败 |
| `packages/polyfill/test/lazy.spec.ts` | 1 | 执行 `lazy.getvalue` 工厂函数与普通值分支（CI Linux worker 分布下 `polyfill/src/Types.ts` 曾被覆盖率虚高判据 V4 误报为新增 `function-count-only` 候选；补真实调用后函数计数不再与模块加载次数相等，`check-coverage-inflation` 恢复仅 5 个冻结基线） |

### 10.2 边界清单与结果

- **VGC1 编解码往返/错误/边缘**：头/页/slice 往返与 bit-exact（cube、small_16 全页与 `.vgm` VMZ8 解码逐字节一致）；截断/坏 magic/版本/flags/段 CRC/页与 slice CRC/载荷 CRC/越界/重复 physOrder/元数据损坏/空与极短缓冲区均返回带 `VGC1` 前缀的可预期错误，不崩溃/不越界；确定性（同输入同参数两次编码逐字节相同）；小确定性夹具复用 `cube.vgm`/`small_16.vgm`，无大资产入库。
- **流式/页缓存（#1059）**：Range 206/`Content-Range`/重试/预取消/超时/`?r=`/200 回退/引导第二阶段 200 降级；页缓存 LRU 与超限；页池预算/LRU 淘汰/驻留/收敛/复位；feedback ring/CPU 兜底/间隔节流；DAG 驻留；Worker 池可控端口（postMessage 抛错/初始化失败降级/严格模式/迟到响应/重建/释放/默认主线程）；loader 过滤/去重/缓存/fallback。**发现并修复 1 处生产边界缺陷**：`worker-decode-pool.ts` 在降级切换主线程时未清零 `initPending`，多 Worker 异步初始化失败会永久挂起 `initAsset`（新增手动端口用例覆盖）。
- **Hi-Z/Visibility Buffer（#1061）**：两阶段 4 桶边界（48/84/112/128 与连续 base）、父子门/二次补洞/潜在漏画边界（`phase2=null` 对照、阶段一无效退化基线）、补洞高 bit 掩码；Hi-Z 金字塔/保守球遮挡/偏置与保护带/小物体尺度边界；r32uint visId 编解码/8×8 tile 边界/软光栅与延迟解析参考对比边界/对比器容差；移动端评估汇总。**无法在 vitest 跑的 GPU 项**：真实 GPU compute/Hi-Z 回读、r32uint 写入/读出与画面对比不在 CI 单测内，由 `packages/feng3d/examples/src/renderer/virtualMeshQualityVerify.mjs`（headless Chrome + Playwright，含漏画/过绘与 tile 数据）与 `virtualMeshVerify.mjs` 承担；CI 运行 `quality.spec.ts` + `qualityEdge.spec.ts` 的 CPU 参考/纯函数最小集合（不冒充 GPU 证据）。
- **编辑器集成（#1062）**：`VirtualMeshAsset` / `VirtualMeshRenderer` 序列化往返、坏数据/缺字段/null 回退、相对/根/URL/反斜杠/越根路径解析（**修复 `resolveVirtualMeshAssetUrl` 无斜杠基准路径误取首字符**）、面板参数与渲染回退（无 WebGPU → `nowebgpu` 明确提示；虚拟几何失败 → 现有网格 `fallback`；`enabled=false` 回退）、场景挂载/选中联动/调试 API、导入导出校验 CLI 全部错误分支（缺参/缺文件/坏 JSON/非法名/资产头/字段不一致）；**修复预览控制器 WebGPU 初始化失败原因被回退提示清空**。与既有 `editorAsset.spec.ts`/`virtualMeshPanel.spec.ts`/`virtualMeshPreview.spec.ts` 不重复、未削弱断言。
- **CI 比较器/基准脚本（#1063）**：在既有 9 条之外补阈值公式/上限边界、基线结构错误累积、15 类硬门禁失败、软件/跨环境 SKIP 与 `--enforce-perf`、CLI 退出码 0/1/2 与 `--json` 输出；比较器单测随根 vitest 自动进 CI，无需新增 workflow。
- **修复范围**：上述 3 处均为小范围边界修复（`streaming/worker-decode-pool.ts`、`data/VirtualMeshAsset.ts`、`editor/src/feng3d/virtualMeshPreview.ts`），不改变公共 API 与已验证行为；既有测试全部保持通过。

### 10.3 覆盖率读数与门禁（本机全量 `vitest run --coverage`）

- 本包：`npx vitest run packages/virtual-mesh` → **24 个常规测试文件 / 181 条通过 + 1 个默认 skip 基准 spec**（新增 5 文件 47 条）；`virtual-mesh` 覆盖率 **行 81.1 / 文件 39/42 / 语句 78.7 / 分支 74.3 / 函数 86.6**（原 79.4 / 39/42 / 76.5 / 69.4 / 83.3；未覆盖仍为 `index.ts` barrel、`data/VirtualMeshStreaming.ts` 类型、`logic/VirtualMeshStreamingSetup.ts` GPU 装配、`streaming/decode-worker.ts` Worker 入口）。
- 编辑器：`packages/editor/test/virtualMesh*.spec.ts` → **4 文件 / 27 条通过**（新增 2 文件 11 条）；`virtualMeshPreview.ts` 行 **99.1**、`virtualMeshPreviewScene.ts` 100、`VirtualMeshAssetFile.ts` 100、`VirtualMeshView.ts` 行 **100**（语句 98.3 / 分支 70.4）；`editor` 包行 **25.0**（100/201 文件、语句 25.0 / 分支 21.5 / 函数 22.0）。
- 比较器/脚本：`scripts/test/virtualMeshBenchThresholds*.spec.ts` → **2 文件 / 14 条通过**（新增 1 文件 5 条）。
- 全量：`npm run test:coverage` 等价的 `vitest run --coverage` → **448 files（447 passed + 1 skipped）/ 4,989 passed + 2 skipped（4,991）**；全局 **67.35 / 58.05 / 61.67 / 68.29**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；`check-coverage-inflation` 通过（基线 5 个 `function-count-only` 不变；新增 `packages/polyfill/test/lazy.spec.ts` 1 条执行 `lazy.getvalue` 消除 CI 上 `polyfill/src/Types.ts` 的 V4 误报）；`coverage-by-package-floors` 通过（`scripts/coverage-floors-baseline.json` 已按实测同步上调 `virtual-mesh` 语句 78.70 / 分支 74.28 / 函数 86.62 / 行 81.08 与 `editor` 24.96 / 21.47 / 22.01 / 25.02，其余包保持原基线）；`coverage-by-package.mjs --check` 与 `docs/CI.md` §1.3 表/全局基线表已同步。
- 兼容/类型/门禁：`eslint --max-warnings 0`（根配置与 `packages/editor/eslint.config.js` 均通过）、`tsc -p packages/virtual-mesh/tsconfig.json --noEmit`、`vue-tsc -p packages/editor/tsconfig.json --noEmit` 通过。
- **#1059 Phase B 后（本机全量 `vitest run --coverage` 实测，2026-12-17；合并 master #1090 后）**：`virtual-mesh` **30 个常规测试文件通过 / 215 条通过 + 3 个默认 skip 基准 spec**（共 33 文件；合并 #1090 `phaseBComponent.spec.ts` 3 条）；覆盖率文件 **51/54**（未覆盖仍为纯类型 `data/VirtualMeshStreaming.ts`、GPU 装配 `logic/VirtualMeshStreamingSetup.ts`、Worker 入口 `streaming/decode-worker.ts`；后两者由浏览器验收 40/40 + 线上预览 17/17 覆盖）、行 **83.0**（83.03）/ 语句 **80.4**（80.40）/ 分支 **74.6**（74.62）/ 函数 **87.6**（87.57）；本机排除 Windows EBUSY 无关 `gateExitCodesRoster.spec.ts` 后全量 **461 files（458 passed + 3 skipped）/ 5,022 passed + 4 skipped（5,026）**（CI Linux 含该 spec 约 462 files / 5,047 passed + 4 skipped）；全局 **68.35 / 59.02 / 62.51 / 69.37**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；`scripts/coverage-floors-baseline.json` 保留 `virtual-mesh` 地板（语句 80.34 / 分支 74.64 / 函数 87.38 / 行 82.96；合并后实测均在门槛内，history 记录）；`check-coverage-inflation` 通过、`coverage-by-package-floors` 通过、`coverage-by-package --check` 表已同步（`docs/CI.md` §1.3）。

### 10.4 覆盖缺口与原因（Phase C / 后续）

| 缺口 | 原因 / 现状 | 后续 |
|---|---|---|
| GPU compute/选层/Hi-Z/Visibility Buffer 真实 GPU 回读（`virtualMeshQualityVerify.mjs` 的 30+ 项、漏画/过绘/tile 对照） | CI runner 无 GPU；Node 单测只能覆盖 CPU 参考/纯函数/着色器生成/可控 mock 设备 | #1063 的 `virtual-mesh-e2e` 真机/跨 GPU 矩阵（已有行为层 CI；真 GPU 由本地脚本/自托管 runner）；#1061 Phase C 真机数据 |
| `VirtualMeshRuntime.ts` GPU pass/绑定/回读路径（约 7% 行）与 `logic/VirtualMeshStreamingSetup.ts`（0%）、`streaming/decode-worker.ts`（0%） | 依赖真实 WebGPU device/View 生命周期与浏览器 Worker 全局；不宜在本批改架构造 mock 设备 | 浏览器脚本 `virtualMeshVerify.mjs`（21 项）/`virtual-mesh-streaming-demo.mjs`（28 项）/`virtualMeshQualityVerify.mjs` 覆盖；若后续需要 Node 可测抽象，可在 #1063/#1065 Phase C 做 device 接口注入 |
| `meshlet-decoder.ts` UV/pos15 分支（约 67% 行）与 `page-pool.ts` UV 跳过/越界分支 | 入库夹具无 UV/pos15 数据；复用 Apache-2.0 解码器按要求只补测试不改算法 | #1060 Phase B 提供带 UV/pos15 合成夹具后补测；或由 #1065 Phase C 合成最小流 |
| VGS1/容器部分防御性分支（如 `hiz.ts` 近平面与光轴覆盖判定在 `near>0` 下数学上不可达、`range-source.ts` `indexEnd<=256`、`dag-residency.ts` rank/组回退） | 当前编码器/合法输入不会产出该形态；保留为防御代码 | 不追求 100%；若格式扩展改变了不变量再补定向用例 |
| 10M+ 资产 / 65,535 页上限 / 大规模 `--merge-disconnected` / 多资产 WMT1 / WTX1 贴图 / PBR 材质解析 | 大资产不入库、单测时间/内存约束；跨资产/贴图格式属 #1060 Phase B 与 #1059 Phase B | #1060/#1059 Phase B 实现后补 Phase C；大资产由 #1063 CI 小资产链路与既有 `citadel_1024` 报告承担 |
| 编辑器真实 WebGPU 渲染/截图/浏览器 e2e（主视口虚拟几何 pass/变换/多组件/拾取、面板加载 `.vgm/.vgc`、流式状态 HUD、项目导入 UI） | Node 单测用 mock 设备/控制器；真实渲染需 headless Chrome + WebGPU | `scripts/virtual-mesh-editor-verify.mjs`（Phase A 51 项）、`scripts/virtual-mesh-editor-phaseb-verify.mjs`（Phase B 57 项，headless Chrome）与编辑器 e2e；#1063 视觉基线 |
| 真实 Android/iOS 移动端兼容（VM issue #7）与真机小物体尺度常量 | 本机无 Android 设备；纯评估逻辑与常量审计已覆盖 | #1061 Phase C / #1063 跨平台矩阵 |

### 10.5 统一命令与资产

```bash
# Phase B 新增测试（可在根直接跑；CI 同一批测试）
npx vitest run packages/virtual-mesh packages/editor/test/virtualMeshPanel.spec.ts \
  packages/editor/test/virtualMeshPreview.spec.ts \
  packages/editor/test/virtualMeshPreviewIntegration.spec.ts \
  packages/editor/test/virtualMeshView.spec.ts \
  scripts/test/virtualMeshBenchThresholds.spec.ts \
  scripts/test/virtualMeshBenchThresholdsEdge.spec.ts
# 全部虚拟几何单测 + 覆盖率（CI 质量门禁同口径）
npx vitest run packages/virtual-mesh
npm run test:coverage
```

- 测试资产：全部复用仓库内小型确定性夹具（`cube.vgm` 439 B、`small_16.vgm` 36,631 B）与测试内合成数据/临时目录（`os.tmpdir()`，测试后清理），不新增二进制资产入库、不写仓库目录、不联网；CLI 用例通过 `process.execPath` 在临时目录执行真实脚本，跨平台确定性无时间戳断言（`--stats` 只断言 `timingsMs`/`env` 存在，不比较具体耗时）。

---

## 11. Phase C 新增测试与 fuzz（#1060 Phase C，2026-12-17；canonical 修复版）

### 11.1 新增/更新测试文件

| 文件 | 条数 | 覆盖点 |
|---|---:|---|
| `packages/virtual-mesh/test/texturesPhaseC.spec.ts` | 10 | VTC1 mip 链（4 encoding×1×1/3×5/17×9/1024 层数、level 0 复用、确定性）；运行时 mip 重编码与离线编码器逐字节一致（含边缘块/非法参数）；下采样（sRGB 线性平均 vs 普通平均、normal 向量归一化、非法尺寸）；1K/2K GPU 显存口径；`uploadVtc1ToGpuTexture`（BC1/BC5/BC4x3 直传、mip 11 层/写入 mipLevel/行对齐/块对齐、BC4x3 3 纹理与 dispose、无 BC 回退 RGBA8+下采样 mip、RAW/1×1/mipLevels 上限）；WTX1 pack/parse/verify/错误输入（损坏 magic/截断/尾随/reserved/重复 url/mime）；PNG 编解码与 VTC1↔AVIF 互转管线（Cb-null YUV Cb≈0、语义默认质量、假工具链互转、PSNR/法线角、无工具链错误、损坏 PNG）；VWP1 贴图去重（共享偏移/verify/parse/运行时一次解码共享对象/统计、无重复 world_demo 92,480 B 不变）；VMR3 `blockSize:'auto'` 取最小/默认 16384 逐字节不变/运行时展开解码含 1..4097 字节尾部 bit-exact；程序化贴图 128 与仓库资源逐字节一致、256 细节倍频确定性与质量阈值 |
| `packages/virtual-mesh/test/pbr.spec.ts`（更新） | 4 | 新增 `resolveVtc1GpuFormat` 映射；BC5/BC4x3 直传、BC4x3 3 纹理/dispose、无 BC 与 `preferCompressedGpuFormat:false` 回退、RAW、usage 透传、256 B 行对齐 |

- 本包全量（本机 `npx vitest run packages/virtual-mesh`）：**32 passed files + 3 skipped (35) / 247 passed + 3 skipped (250)**；3 个 skip 为默认跳过的基准 spec（`vgc-codec-bench.spec.ts`、`assets-bench.spec.ts`、`streamingPhaseBBench.spec.ts`）。
- 全量覆盖率（本机 Windows 排除无关 `scripts/test/gateExitCodesRoster.spec.ts` 已知 EBUSY 抖动；CI Linux 全量以 actual run 为准）：461 passed files + 3 skipped / 5,061 passed + 4 skipped；全局 68.76 / 59.53 / 62.82 / 69.76；`virtual-mesh` 文件 58/61、行 83.5 / 语句 81.1 / 分支 75.1 / 函数 87.9；`coverage-floors`/`coverage-inflation`/`coverage-by-package --check` 通过（详见 `docs/CI.md` §1.3 与 CI 账本）。

### 11.2 大 fuzz（Phase C 审核 P2-3 修复后 canonical）

- 命令：`node scripts/fuzz-virtual-mesh-codec.mjs --iterations 2000 --seed 1060 --json docs/benchmarks/1060c-fuzz-report.json`
- 修复内容：每目标加入确定性合法语料变体（`variants`：VGC1 8 / VMR3 5 / VTC1 6 / VWP1 4 / WTX1 4 / PNG 5；variant 迭代 `iter % 7 === 6`），新增 VTC1 保留字节（offset 40..59）翻转 + 重算头 CRC 的良性变异，并补全 VGC1/VWP1 拒绝原因白名单（`unsupported flags`/`metadataCodec`/`page cluster`/`cluster sum`）。
- 目标：VGC1(768B)、VMR3(2322B)、VTC1(136B)、VWP1(3336B)、WTX1(654B)、PNG(465B)；变异：位翻转/截断/覆盖/头字段篡改（同步头 CRC）/极端长度/尾部注入（WTX1 头 count/reserved/条目头；PNG IHDR/IDAT）+ 合法语料变体。
- 结果（入库 `docs/benchmarks/1060c-fuzz-report.json`，`format=f3d-vm-codec-fuzz/2`、`gitHead=dac0a92a5`、`workingTreeDirtyAtRun=false`）：
  - **iterations=2000 seed=1060 accepted=516 rejected=1484 validVariantIters=285 failures=0 / RESULT=OK**（确定性，同 seed 同结果）；
  - **分目标 accepted/total**：VGC1 **76/334**、VMR3 **49/334**、VTC1 **96/333**、VWP1 **49/333**、WTX1 **151/333**、PNG **95/333**（6 目标均产生有效 accepted 样本，旧版 VMR3/VTC1/VWP1 accepted=0 缺口已闭合）；
  - CI 默认 300 次同样可跑：accepted 73 / rejected 227 / failures 0（VGC1 8/50、VMR3 8/50、VTC1 14/50、VWP1 7/50、WTX1 21/50、PNG 15/50）。
- 运行时确定性模糊：`vmr3-edge.spec.ts`（160 次）+ `vtc1.spec.ts`（120 次）保持通过；Phase C 新格式（VTC1 mip/BC 上传/WTX1/PNG/VWP1 去重/VMR3 auto）由 `texturesPhaseC.spec.ts` 覆盖。

### 11.3 覆盖缺口与原因（Phase C 后仍留）

- `uploadVtc1ToGpuTexture` 真实 GPU 路径由 `scripts/verify-virtual-mesh-textures-phasec.mjs`（headless Chrome 159.0.8154.60，1440×840 DPR=1，adapter nvidia/ampere，27/27 PASS）验证，CI 无 GPU 的 vitest 仅用模拟 device 验证调用/格式/统计；
- AVIF 编解码是可选外部工具链（`@jsquash/avif` 临时安装或系统 `avifenc/avifdec`），CI 零依赖链路只测 VTC1↔PNG/WTX1 与工具链缺失保护；
- VMR3 Order-1/列级建模/免重组直解、VWP1 实例旋转/非均匀缩放/同实例多材质、跨 GPU/移动端矩阵未实现（见 world.md §13.8）；流式分片/页边界的 Phase C 端到端浏览器验证未做（归 #1059/#1063）。
---

## 12. #1062 Phase C（编辑器侧补全，2026-12-17）

- **新增单测（6 文件 / 25 条）**：`packages/virtual-mesh/test/phaseCSharedCache.spec.ts`（4：共享资产实例缓存并发去重/引用计数/统计/失败重试/隔离/在途重置、assetId-only 校验）；`packages/editor/test/virtualMeshSceneLighting.spec.ts`（4：场景方向光/环境/阴影提取、局部光方向变换、默认共享 PBR 材质）；`packages/editor/test/editorWebGPU.spec.ts`（4：统一 `initEditorWebGPU` 成功/失败/无效设备销毁、预览 `waitForWebGPU` 共享/自建设备与生命周期）；`packages/editor/test/virtualMeshViewportPhaseC.spec.ts`（5：`overlayDepth`/共享资产缓存/场景光照与 `setLighting`/异步 GPU 统计与节流失败恢复/`frameMs` 与独立 passCount/assetId 引用与回退）；`packages/editor/test/virtualMeshProjectPhaseC.spec.ts`（5：确定性 assetId/清单/`.meta` 重命名/引用解析回退/`assetId:` 令牌/批量导入错误隔离）；`packages/editor/test/virtualMeshBrowser.spec.ts`（3：虚拟几何文件识别/缩略图映射/文件缩略图优先级与占位）。
- **Headless**：新增 `scripts/virtual-mesh-editor-phasec-verify.mjs`（`citadel_128.vgm` + `cube.vgm` + 右键导入 `cube-import.vgm`，headless Chrome）**48/48 PASS**，0 pageerror/0 console error/0 失败请求；Phase B 脚本 57/57 在 Phase C 代码上回归通过。覆盖主视口共享深度/场景光照/阴影（34 pass/组件、阴影 mapSize=1024、方向光旋转差异 2.24%）、共享资产缓存（双组件 `loads=1/hits=1/savedGeometryBytes=8,144,896 B`、引用计数 2→1→0→重建）、异步 GPU 统计（回读簇/三角/LOD/阴影/三角剔除 + `frameMs`）、资源浏览器缩略图网格/列表/右键菜单/导入登记 `.meta`、assetId 仅 id 引用保存重载与缺失回退/报错、预览 `deviceSource=editor`。
- **覆盖缺口（仍适用）**：`VirtualMeshRuntime.ts` GPU pass/绑定/overlayDepth/共享缓冲/异步回读路径依赖真实 WebGPU 设备，由 headless 脚本与示例验收覆盖（Node 单测覆盖共享缓存/光照纯函数与编辑器控制器 mock 边界）；流式跨运行时共享 GPU 页池、场景阴影图完全共享、GPU timestamp 帧时、大资产/Android 真机矩阵归 #1059C/#1061C/#1063。
- **命令**：`npx vitest run packages/virtual-mesh packages/editor`；`node scripts/virtual-mesh-editor-phasec-verify.mjs --out tmp/vm-editor-phasec-evidence`。

---

## 13. #1059 Phase C（流式加载 Phase C 测试与基准，2026-12-17）

| 文件 | 条数 | 覆盖点 |
|---|---:|---|
| `packages/virtual-mesh/test/streamingPhaseC.spec.ts` | 9 | feedback ring 场景规模自适应策略（显式固定/旧默认回退/citadel_1024 初始 32768·容量 65536/上下限与 64 对齐/非法值）、`growFeedbackRingSize` 翻倍/按 count 取 2 的幂/封顶、控制器 `feedbackCount` 截断触发扩容回调与容量用尽后 CPU 需求并集；低预算准入控制对比无准入（需求 > 容量时淘汰/重复请求被抑制、覆盖率/未收敛如实）；跨 runtime 统一 GPU 4 KB 页池（统一缓冲布局/流容量 4 KB 对齐/保留哑页块/块基址关系/内容回读/多 owner 共享预算/淘汰复用/LRU/引用计数/释放无泄漏）；共享 GPU 页池适配器 + 双 runtime 控制器并发流式（共享预算/块不冲突/内容隔离/释放）；共享 Worker 解码池（2 Worker 服务 2 资产 bit-exact/每 Worker 2 次带 `assetId` init/句柄释放不销毁池/降级主线程/failInit 降级）；VWP1 世界共享解码池 + 贴图并行 Range（并发 4 峰值 4/顺序 1 峰值 1/请求与字节一致/跨世界复用共享池不新建 Worker） |
| `packages/virtual-mesh/test/streamingPhaseCEdge.spec.ts` | 12 | `shared-gpu-page-pool` 参数校验/推荐流比例/零顶点仅载荷页/预算耗尽与无牺牲页 budget-exhausted/引用计数保护/复位/四条流读写回读/适配器全部方法（自动 ownerId、未知 extent 回退、本地淘汰映射、释放幂等、统计回退、LRU 淘汰）/SharedPagePool 补充 API（acquirePages/evictLRU/getBlockRange/residentKeys/residentPagesOf/引用释放）；控制器准入优先级 page-id/none/配额/关闭需求保护/冷却 0 与冷却跳过/安装失败无槽拒绝、ring 超容量且关闭 CPU 并集、waitForConverged 轮询延迟；共享 Worker 句柄 root 解码（Worker/主线程）/重复 init/释放后错误/空 assetId/禁止降级抛错；世界贴图缓存命中/未知资产贴图/重复 loadAllTextures/预取消/并发 clamp/空取页/未知资产取页/外部 AbortSignal |
| `packages/virtual-mesh/test/streamingPhaseCBench.spec.ts`（默认 skip） | 1 | 环境变量 `VM_STREAMING_PHASEC_BENCH_OUT` 触发：统一 GPU 池 vs 独立 arena（世界 3 资产、citadel_128 真实页尺寸 138 页 vs 129 槽/推荐流比例）、feedback ring 策略（citadel_1024 规模参数）、2 MB 准入 churn 模型（20 轮 pump：淘汰 608→0/请求 640→32）、共享解码池 Worker 数（12→4） |
| `packages/virtual-mesh/test/streamingPhaseD.spec.ts` | 5 | 预算感知 LOD（需求超容量 → CPU 估算求最小阈值倍率/阈值变更当轮不拉旧缺页/下一轮收敛）；`planSliceSpans` 合并与间隙/数量/字节拆分；主线程 `fetchSliceBundle` 连续 slice 合并 1 次 Range 206 + 页载荷 bit-exact + 统计；Worker 内 fetch + 合并 Range（真实 Range 服务器 + 假 Worker 执行同一 `startDecodeWorker` 运行时：`workerFetchSupported/requests=1/206=1/mergedSlices=3` + bit-exact）；Worker 内 fetch 失败回退主线程拉取（`workerFetchFallbacks≥1`/主线程合并成功/bit-exact） |
| `packages/virtual-mesh/test/streamingPhaseE.spec.ts` | 5 | HTTP/2 gap planner RTT 档位与显式覆盖（`resolveRangeGapPolicy`）；世界级跨 slice 缺口规划（`world.fetchDecodePages` API 口径）去重/优先级/合并 gap/跨资产独立 span/`maxSlices` 拆分/按资产策略（`planWorldSliceSpans`）；`slice-source` 低 RTT 不桥接间隙 vs 高 RTT 桥接并缓存间隙 slice（后续 0 Range 命中）；`world.fetchDecodePages` 缺失页去重 + 跨 slice 合并 span（真实 Range 服务器 + 假 Worker 执行 `startDecodeWorker`：Worker 2×206/0 回退/主线程 0 ms/bit-exact/二次全缓存 0 Range）；Worker fetch 失败回退主线程拉取（跨 slice 合并仍 bit-exact）；P3 加固：前置 `assets.size=2`/`assetErrors=0` 断言，墙钟 RTT 档位断言由固定低档改为合法档位 `h2-parallel|merge`（跨 slice 合并/去重计数确定性） |
| `packages/virtual-mesh/test/streamingPhaseE2.spec.ts` | 5 | 世界运行时接入世界级 planner 与跨资产/GPU 去重（#1059 Phase E2）：① `planWorldSliceSpans` 跨资产 span 合并（`segments/assetIds/crossAsset`、gap/字节上限、关闭回退）；② `world.fetchDecodePages` 跨资产 span 一次 Range + 各资产 Worker 解码（`prefetchedSlices`、主线程 0 ms、bit-exact、关闭跨资产合并 2 次 Worker fetch、资产引导合并统计）；③ `createWorldPageFetchScheduler` 同批跨实例/跨资产请求合并为一次世界调用（去重页/跨资产 span/统计归属/二次全缓存 0 Range）；④ 控制器注入 `fetchDecodePages` 走世界调度器（`worldPlanCalls>0`、收敛、bit-exact）；⑤ 共享 GPU 解码流去重（同 shareKey 跨 owner 复用 indices/payload 块与偏移、vertex 独立、关闭对照分配不同块、used/upload 字节下降、共享块读取一致、单 owner 淘汰保留共享块/最后引用释放） |

- 测试命令（**Phase E2 历史快照，非当前计数；当前计数见 §16：58 文件 / 54 passed + 4 skipped 基准 / 420 passed + 4 skipped（424）、全仓 501 文件 / 5,312 passed + 5 skipped（5,317）、浏览器 78/78 PASS**）：`npx vitest run packages/virtual-mesh`（Phase E2 新增 `streamingPhaseE2.spec.ts` 5 条；合并 master #1105 E2 上传/压缩后当时 `virtual-mesh` **51 文件（47 passed + 4 skipped 基准）/ 374 passed + 4 skipped（378）**；全仓 **493 文件（489 passed + 4 skipped）/ 5,259 passed + 5 skipped（5,264）**（本机 Windows 全量，CI Linux 以实际 run 为准））；浏览器 e2e：`node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasee2 --report-json tmp/vm-streaming-phasee2/report.json --large-asset <citadel_1024.vgc> --eval-world <world_eval.vwp1> --eval-real-world <world_real_eval.vwp1>`（**81/81 PASS**，含 Phase C/D 回归 + 10M+ 96/32/36 MB 条件限定对照 + 画质/相机静态帧对比 + Phase E 世界多 slice/同资产多实例共享/真实 2K PBR 世界包 + Phase E2 世界级 planner 运行时/资产引导合并/planner 回退对照/GPU 解码流去重；**检查净增 18 项 = evalWorld 8 + realWorld 4 + Phase E2 6（63→75→81，无删除/替换）**；报告含 `worldStatsScope`/`extraWorldsStats`/`worldStatsReconciliation` 对账（primary + extraWorlds = network）与 `worldPlanCalls/worldPlannedSpans/worldMergedSpans/worldDedupedPages/worldRequestedPages`（Phase E2 世界运行时已接入世界级 planner）、`bridgedSlices=0` 说明；无 `--large-asset` 时如实跳过并标注）。
- 基准：`node scripts/bench-virtual-mesh-streaming-phasec.mjs --out docs/benchmarks/1059c-streaming-phasec.json --csv docs/benchmarks/1059c-streaming-phasec.csv --browser-report docs/benchmarks/1059c-streaming-phasec-browser.json`。
- 覆盖缺口：`VirtualMeshStreamingSetup` / `VirtualMeshRuntime` 的 GPU 绑定与共享缓冲上传路径仍由 headless Chrome 浏览器脚本覆盖（Node 侧以 `SharedGpuPagePool` 内存镜像 + 适配器单测覆盖布局/分配/回收/内容/控制器集成）；共享池自有资源已释放（`residentPages=0`、`owners=0`、`usedBytes=13,312 B` 仅剩哑页块）；设备侧剩余约 25.5 MB 由引擎 View 管线/绑定组缓存持有至重建/GC；整机无泄漏未由本次单次快照证明；Phase D 的 LOD 阈值估算（`estimateDemandPagesForScale` 真实 CPU 参考）与 Worker 内 fetch 真实浏览器路径由 10M+ headless 验收覆盖（Node 用注入 estimator/假 Worker 执行同一 Worker 运行时覆盖协议与回退）；Phase E 的 RTT 自适应 gap planner/世界级规划（`world.fetchDecodePages` API）/桥接间隙缓存由 `streamingPhaseE.spec.ts` 覆盖；**Phase E2 的世界页调度器/跨资产 span 预取解码/控制器注入/GPU 解码流去重由 `streamingPhaseE2.spec.ts` 覆盖，浏览器世界运行时已接入 `world.fetchDecodePages`/`planWorldSliceSpans`（81/81 验收含 `worldShared.worldPlannerRuntime`、`evalWorld.worldPlannerRuntime/Fallback/RuntimeCompare`、`evalWorld.gpuDecodedDedupe`）**；浏览器世界评估包/同资产多实例共享/GPU 解码流去重（`network/instanceShare` 与 `?dedupeDecoded=0` 口径 + report `worldStatsReconciliation` 对账）/真实 2K PBR 世界包由 headless 验收覆盖；详见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.2/§9.3/§9.4/§9.5。

---

## 14. #1065 Phase C 测试/覆盖补齐（2026-12-17）

> 范围：为已合并的 Phase C 新功能（#1059C 统一 GPU 4 KB 页池/自适应 ring/32MB 准入/共享 Worker 解码池/世界贴图并行 Range；#1060C BC 直传/mip/AVIF-WTX1/VWP1 去重/VMR3；#1062C 编辑器共享深度/光照/阴影/缓存/assetId/异步 GPU 统计/设备统一；#1064 文档站脚本）补新增独立的单元/不变量/错误路径/边界测试，不重复既有测试、不新增依赖/二进制资产入库、不修改 #1061C 画质文件；测试发现 3 处真实缺陷并以最小生产修复处理（见 §14.2）。

### 14.1 新增测试文件 / 用例数 / 覆盖点（9 文件 / 44 条）

| 文件 | 条数 | 覆盖点 |
|---|---:|---|
| `packages/virtual-mesh/test/sharedGpuPagePoolDevice.spec.ts` | 4 | 虚拟 `GPUDevice` 装配统一 GPU 4 KB 页池（4 缓冲 `mappedAtCreation` 创建、`queue.writeBuffer` 写入内容核对、`readBuffer` 回读、dispose 经 `flushDeferredReleases` 销毁、超 `maxStorageBufferBindingSize` 构造报错、disposed 后安全）；`retainPayload=false`/`streamShares.indices=0`/份额非法/`recommendSharedGpuStreamShares` 非有限输入；`SharedPagePool` 预算校验/非法页号/注入估尺寸钩子（非法值回退 `maxPageBytes`）/重复安装复用/引用共享命中/受保护键不淘汰/无牺牲页 `budget-exhausted`/非法 `byteSize`/空载荷/超长/非法页号/复位与手动淘汰 |
| `packages/virtual-mesh/test/streamingPhaseCWorkerErrors.spec.ts` | 6 | 默认 Worker 创建与 `hardwareConcurrency`（3 → 2 / 8 → 封顶 4）；init error 消息/init `onerror` 降级与严格抛错；运行期 `onerror` 在途拒绝 + 重建失败降级、dispatch `postMessage` 抛错重建与恢复；排队取消、在途取消终止 Worker、迟到响应忽略、error 响应、未知 `ready`；已有 Worker 追加资产：部分成功继续、全部失败降级/严格抛错；主线程解码后取消守卫（`AbortSignal.aborted` 变真）、未初始化句柄与池、dispose 拒绝在途任务/终止 Worker 并收敛挂起 init、空 `assetId` 拒绝 |
| `packages/virtual-mesh/test/streamingPhaseCErrorPaths.spec.ts` | 6 | 世界流式：`Content-Range` 缺 total 抛错、前缀第二次 Range 返回 200 整包回退、`fetchWorldBytes` 整包回退长度不一致（隔离/非隔离）；取页失败隔离返回 `failedAssets/failedTasks` 与非隔离抛错、在途取消 `cancelledTasks/cancelledAssets`、未知资产隔离/非隔离、未打开资产 + 预取消 abort 打开失败、slice 访问越界；贴图并行单张贴图失败传播与另一 runner 提前退出、运行中取消 `AbortError`；控制器 CPU 兜底抛错/非法页过滤、legacy `Uint32Array` 回读、`count=NaN`、ring effectiveSize 增长同步容量、overflow 无回调 + CPU 并集抛错、无准入安装失败不写 `admissionRejectedNoSlot`、根页/无效 rank 分组跳过、`onFrameRendered` 空闲/节流跳过分支、并发 pump 合并、`waitForIdle` 等待在途、init 幂等与根页安装失败 |
| `packages/virtual-mesh/test/formatPhaseCErrorPaths.spec.ts` | 12 | VMR3 解码器确定性错误分支（rawBytes 上限/压缩比、blockCount 容器容量、块头截断、频次表截断/重复符号/频次为 0/频次和/状态截断、varint 过长、载荷截断与终态循环、解码字节数不一致、原始 CRC）；VWP1 头校验/段边界对齐重叠/blob 区域/前缀过短/稀疏前缀不可读；段 CRC/manifest UTF-8/JSON/format/计数不一致；四表非法 ID/UTF-8/重复 ID/范围/过长/CRC/magic/尾随字节/材质/实例索引越界与空材质/未知资产 API；VTC1 mip 非法尺寸/层数/均匀块 BC1·BC5·BC4x3 编码/非法载荷/下采样边界/normal 与 RAW mip 链；PNG 截断/缺 IHDR/filter；AVIF 指标尺寸不一致/相同图 99/cbNull/normal 角；世界静态加载器默认 fetch/HTTP 404/进度阶段/资产 fetcher 缺 `#assetId`/内嵌资产损坏与贴图损坏包装/仅元数据加载/`loadVirtualWorldWithFallback` 成功、无回退抛原错、单资产回退成功与组合失败 |
| `packages/editor/test/virtualMeshViewportPhaseCEdge.spec.ts` | 3 | 主视口控制器：引用解析同步抛错/异步拒绝/空 URL 默认提示/带 warning 加载并上报/同键不重试；runtime 创建失败回退、陈旧创建回收且 dispose 抛错捕获、旧 runtime dispose 抛错、加载中改键取消、禁用/释放失败与无设备释放；流式参数透传、共享深度、实时参数全字段同步与 modelScale 包围盒、光照 `setLighting` 抛错与阴影 revision、异步 GPU 统计代次过期成功/失败忽略、查询方法抛错/NaN 回退 null、`waitForComponent` 未注册/禁用/超时/disposed 分支 |
| `packages/editor/test/virtualMeshProjectLightingEdge.spec.ts` | 4 | 引用映射（前导 `/`、`..`、反斜杠、相对基准、描述/无效描述/缺失描述/外部 URL）；assetId 解析（注入解析器抛错/非法/补 id、meta 损坏、描述损坏/非法/读取异常、原始资产 `.meta.guid` 命中与读取异常、`assetId:` 缺失回退/空引用/描述/路径解析）；缩略图 data URL/svg/占位/读取失败/无宿主/无描述、`.vgm`/`.vgc` 导入元数据/非法扩展/过小、无宿主导入拒绝、批量导入未知文件名与非 Error 错误、仅 `readdir/isDirectory` FS 列表、坏描述/坏原始跳过/已描述跳过/列目录异常；浏览器缩略图映射缺省 name/assetId 与未命中占位；场景光照未注册场景/未挂载 Scene/禁用方向光/缺省颜色强度环境色/零方向与非法矩阵容错 |
| `packages/editor/test/oavVirtualMeshAssetEdge.spec.ts` | 2 | 检查器虚拟几何资产控件：标签回退/非对象 owner/元数据字段裁剪与“仅引用”提示/`currentEntry` 按 id、url、name 命中/thumbnailOverride 与 watch 清理/`selectedPath` 清空与按 selectedPath/url/resolvedUrl 命中/assetId 消息；异步解析 assetId 警告/命中/默认/未变化/失败与空 token；清单混合类型过滤、data: 缩略图、命中条目跳过兜底、刷新无当前资产/无匹配条目 |
| `packages/editor/test/editorWebGPUEdge.spec.ts` | 3 | `initEditorWebGPU` init 返回 undefined 回退实例、非 Error 异常字符串消息；预览 `enabled=false` 回退、快速连续加载代次取消（验证修复后第二次 `loadAsset` 返回 true）、共享设备监听只注册一次、`uncapturederror` 记录上限 20、`waitForConverged` 无运行时/非流式/流式 true·false 透传、dispose 时 runtime dispose 抛错捕获且后置无 runtime 返回 false；陈旧 runtime 创建完成按代次取消释放、创建失败回退现有网格、初始化失败且无设备 → `nowebgpu` 原因 |
| `scripts/test/docsSiteScripts.spec.ts` | 4 | `rewriteMarkdownLinks`（外链/锚点/协议相对/空目标/query/hash/title、图片守恒与越出 docs raw 外链、站内 md 根相对、`docs/README.md → docs-center.md`、非 md/目录 GitHub blob/tree、仓库内文件、越界原样）；`buildDocsSite` 两次构建 manifest 逐字节一致 + 产物结构；`checkStatic` 正常产物 PASS 与缺必需产物/配置缺失/内部链接未归一化/非 md 未外链/目标不存在/图片缺失/本机 D 盘路径/manifest 页面数·标题·页面缺失全部报错且外链与锚点不误报；`checkOnlineLinks` 200/404/网络异常记录与整体 ok |

- 本批读取（本机 Windows 全量 `node node_modules/vitest/vitest.mjs run --coverage --maxWorkers=4`，无排除、全量含 `gateExitCodesRoster.spec.ts`）：**483 files（479 passed + 4 skipped）/ 5176 passed + 5 skipped（5181）**（较本批前 +9 文件 +44 条）；`virtual-mesh` **43 个 spec 文件 / 39 passed + 4 skipped 基准 / 300 passed + 4 skipped**；`editor` 14 个 `virtualMesh*.spec.ts` + OAV/设备相关 spec 全通过。
- 覆盖率（精确，`coverage-summary.json`）：`virtual-mesh` 文件 **60/63**、语句 **82.85**（10240/12360）/ 分支 **77.69**（4430/5702）/ 函数 **88.72**（865/975）/ 行 **84.69**（8771/10357）（原 81.6 / 75.0 / 88.1 / 83.9）；`editor` 文件 **108/208**、语句 **31.36**（3636/11594）/ 分支 **29.25**（1948/6659）/ 函数 **26.00**（592/2277）/ 行 **31.42**（3210/10216）（原 30.8 / 27.9 / 25.8 / 31.0）；全局 **69.45 / 60.79 / 63.28 / 70.35**（语句/分支/函数/行；原 68.60 / 59.43 / 62.78 / 69.62），阈值 `52/42/45/52` 未变；`check-coverage-inflation` 通过（5 个 `function-count-only` 冻结基线不变）；`coverage-by-package-floors` 通过（**未下调地板**：`virtual-mesh` 80.34/74.64/87.38/82.96、`editor` 24.96/21.47/22.01/25.02；本批实测余量扩大，未执行 `--update`）；`coverage-by-package.mjs --check` 通过（`docs/CI.md` §1.3 的 `virtual-mesh`/`editor` 行与全局基线表已同步实测）。

### 14.2 测试发现并最小修复的真实缺陷（3 处，不改变既有正常路径）

| 文件 | 缺陷 | 最小修复 | 回归用例 |
|---|---|---|---|
| `packages/virtual-mesh/src/GPU/shared-gpu-page-pool.ts` | `streamShares.indices = 0`（禁用索引流，配合 `retainPayload:false` 仅用顶点流）时索引 arena 以 0 预算构造抛 `共享页 arena 预算非法：0`，与代码里已有的 `indicesBytes > 0` 分支设计矛盾 | 索引 arena 预算取下限 `Math.max(blockBytes, indicesBytes)`（实际分配仍由容量校验拒绝索引块），不改流容量/统计口径 | `sharedGpuPagePoolDevice.spec.ts`：仅顶点流安装成功、索引/载荷流拒绝、`gpuBuffers.indices === null` |
| `packages/virtual-mesh/src/GPU/shared-gpu-page-pool.ts` | `recommendSharedGpuStreamShares` 对含 `NaN` 的 extent 计算 `Math.max(0, NaN) = NaN`，返回 `{vertex:NaN, indices:NaN, payload:NaN}`，后续预算比例失效 | 对 extent 的 `vertexCount/indexWordCount/payloadBytes` 先做 `Number.isFinite` 归一（非有限按 0），负值仍钳制 0 | 同文件：非法 extent 回退默认比例 `0.5/0.24/0.26` |
| `packages/editor/src/feng3d/virtualMeshPreview.ts` | 并发 `loadAsset` 时旧代次在 `await ensureWebGPU()` / 异常捕获后调用 `settleReady(false)`，但 `beginReady()` 已把 `resolveReady` 切到新代次，导致**新代次加载成功时 `waitForReady` 仍被旧代次决议为 false** | 过期代次（`myGeneration !== generation` / `disposed`）直接 `return ready`，不再调用 `settleReady(false)`（旧 `ready` 已由新代次 `beginReady()` 决议 false；当前代次的 fallback/失败路径保留 `settleReady(false)`） | `editorWebGPUEdge.spec.ts`：`p1`/`p2` 并发加载 `r1=false, r2=true`、陈旧 runtime 回收；既有 `editorWebGPU.spec.ts` 4 条与 `virtualMeshPreviewIntegration.spec.ts` 5 条保持通过 |

### 14.3 验证与命令

```bash
# 新增测试（可与既有 spec 一起跑）
node node_modules/vitest/vitest.mjs run packages/virtual-mesh/test/sharedGpuPagePoolDevice.spec.ts \
  packages/virtual-mesh/test/streamingPhaseCWorkerErrors.spec.ts \
  packages/virtual-mesh/test/streamingPhaseCErrorPaths.spec.ts \
  packages/virtual-mesh/test/formatPhaseCErrorPaths.spec.ts \
  packages/editor/test/virtualMeshViewportPhaseCEdge.spec.ts \
  packages/editor/test/virtualMeshProjectLightingEdge.spec.ts \
  packages/editor/test/oavVirtualMeshAssetEdge.spec.ts \
  packages/editor/test/editorWebGPUEdge.spec.ts \
  scripts/test/docsSiteScripts.spec.ts
# 全量测试与覆盖率（CI 质量门禁同口径）
npm run test:coverage
# 文档站静态构建与校验（本机实测 PASS：页面 59、复制资产 107、链接重写 637、内链 871/外链 449/图片 1、坏链 0）
node scripts/build-docs-site.mjs --quiet && node scripts/check-docs-site.mjs
```

- 本批改动/新增文件 eslint（根配置与 `packages/editor/eslint.config.js`）`--max-warnings 0` 通过；未新增依赖/二进制资产/截图入仓；未修改 #1061C 画质文件与既有 e2e 场景/基线（8 场景 / 7 基线 / 资产交接 / 编辑器 e2e 未改动，CI 仍按原门禁运行）。
- 说明：本机全量覆盖率在 Windows 上以 `--maxWorkers=4` 运行（全量 483 files 全部通过、退出码 0；此前并行默认 worker 在系统内存压力下曾出现 worker 崩溃，属本机环境，非测试失败）；CI Linux 以 `npm run test:coverage` 实际 run 为准，`docs/CI.md` §1 的 483/5181 为本机读数。

### 14.4 仍未闭合 / 留 #1063/#1061C 的缺口（#1065 保持 OPEN）

- 真实 GPU compute 回读（Hi-Z/Visibility Buffer/共享 GPU 池真实设备内容回读的浏览器端验证）仍由既有 headless Chunk 脚本/示例验收与 #1063 跨 GPU 矩阵承担；本批仅新增 Node 侧虚拟 `GPUDevice` 装配/调用/回读/释放断言与真实 `WebGPUBuffer` 销毁路径覆盖，不作为真实 GPU 渲染证据。
- 10M+ 资产、Android/真机、跨机/跨浏览器/D3D12 GPU 矩阵与性能阈值/视觉基线归 #1063 / #1061C（本批不新增大基准、不改 e2e 基线）。
- `VirtualMeshRuntime.ts` GPU pass/绑定/overlayDepth/共享缓冲上传、`VirtualMeshStreamingSetup.ts`、`streaming/decode-worker.ts` 仍非 Node 覆盖率主体（由 headless 脚本覆盖真实路径）；`virtualMeshViewport.ts`/`virtualMeshPreview.ts` 仍有少量防御性/异常组合分支未覆盖（不影响门禁与地板）。
- `docs/CI.md` 中历史段落保留当时读数（不重写历史）；最新计数以 §1 基线行、§1.3 表/全局表与本 §14 为准。

---

## 15. 核心冲刺 E2 贴图上传/压缩测试（#1060/#1061 剩余，2026-12-18）

- **新增单测**：`packages/virtual-mesh/test/textureWorkerPhaseE2.spec.ts` 5 条——VTCM 离线工具与运行时 `buildVtc1MipCache` 逐字节一致 / `parseVtc1MipCache` 还原链与 `generateVtc1MipChain` 一致 / magic/版本/源不匹配/截断/尾随/载荷翻转拒绝；贴图 Worker 池 `mipChain` 与主线程逐字节一致 + worker/main 统计 + `onerror` 回退主线程 + 1 层/maxMipLevels/非法输入；`decodeVtc1`/`decodeImage` Worker 协议（含注入 `createImageBitmap`/`OffscreenCanvas` 替身与错误路径）；`loadPbrMaterialFromUrls` Worker mip（4 通道全部与同步逐字节一致）/ pregen 命中（4/4、无 Worker 任务、主线程阻塞 0）/ pregen 未命中回退 Worker / `mip=sync` / 无 BC RGBA8 Worker 解码 / Worker 失败回退同步；`createPbrMaterialFromVtc1Bytes` 世界贴图全通道 BC 直传（ORM 拆分、4 通道 Worker mip、与 RGB 回退）与 `createPixelsTextureData(reuseBuffer)` 拷贝隔离。
- **验收脚本**：`packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs` 扩至 **16/16 checks**（新增 3 项 E2：Worker mip vs 同步、预生成 VTCM 命中/像素一致、AVIF Worker 解码 vs 主线程；新旧 expected 确定性字段 0 差异）；新增 `scripts/verify-virtual-mesh-upload-phasee2.mjs` **8/8 checks**（默认世界回归 + 真实 2K 世界包 RGBA8 Worker/主线程解码 A/B + BC 直传 Worker/同步 A/B + BC vs RGBA8 画质 + 流式 BC/RGBA8）。
- **Phase E2 历史计数（2026-12-18 快照，非当前；当前见 §16）**：`vitest run packages/virtual-mesh` **47 passed files + 4 skipped（51）/ 374 passed + 4 skipped（378）**（合并 #1106 世界/流式 Phase E2 后）；新增 `scripts/verify-virtual-mesh-upload-phasee2.mjs` 与 `tools/vgm-offline/vtc1-mip-cache.mjs`（Node 侧工具由单测导入覆盖）。
- **覆盖缺口**：`texture-worker.ts` 入口（Worker 线程入口，Node 覆盖率不计入，协议由 `texture-worker-runtime.ts` + 假 Worker 单测与真实浏览器验证覆盖）；Worker `decode-image` 真实浏览器路径由 Demo/世界验收覆盖；VWP1 世界贴图离线 VTCM 已由 #1060 Phase F-A §16 补齐（内嵌 `mipCache` + 流式 Range + pregen/auto 命中；单测见 `worldPhaseF1060.spec.ts` 6 条），Phase E2 当轮仍留 VWP1 AVIF 直存/BC7、ORM Cb-null 决策与真实 2K 素材入库/托管策略（历史口径；VWP1 AVIF 直存与 ORM Cb-null 已分别由 §20/§21 交付，当前见 [virtual-mesh-world.md](./virtual-mesh-world.md) §16.6/§16.7）。

---

## 16. #1059 Phase F 跨变换实例共享测试（着色器侧实例变换 + 四流 GPU 共享，2026-12-22）

- **新增单测**：`packages/virtual-mesh/test/crossTransformSharing.spec.ts` 4 条——① `resolveInstanceTransformVec4` 缺省/null/非有限值回退 `[0,0,0,1]` 与合法平移+均匀缩放透传；② `buildShadowUniformValues` / `buildSharedShadowUniformValues` / `buildTriCullUniformValues` 输出 `instanceTransform` vec4（缺省/显式；AABB/阴影相机/参数不因 uniform 改写）；③ `buildVmRenderShaders().vertex`、`buildVmShadowVertexShader()`、`buildVmTriCullShader()`、`buildVmVisibilityShaders()`（vertex/depthVertex/resolve）WGSL 均含 `instanceTransform` 平移+缩放与 `instanceTransform : vec4<f32>` 结构成员；④ 逐三角形剔除 CPU 参考与着色器同公式（`worldPos = localPos * (modelScale * scale) + translation` 与手工烘焙进顶点结果一致：输入 2 三角形、可见记录/计数/背面剔除一致）。
- **更新单测**：`packages/virtual-mesh/test/streamingPhaseE2.spec.ts` 共享 GPU 解码流去重用例改为四流共享断言——`sharedVertices/sharedIndices/sharedPayload` 均 true、`vertexBlockStart/vertBase/vertexPosByteOffset/vertexNormalByteOffset` 与首实例一致、`planAndEvict` 对共享页不预留容量、`sharedStreamVertexBlocksSaved/BytesSaved` 统计、四流内容读取一致、首 owner 淘汰保留共享块（`vertex.usedBlocks>1`）、最后引用淘汰后四流均回收到仅哑页块（`indices/payload/vertex.usedBlocks=1`）；关闭 `dedupeDecodedStreams` 时顶点流也各自独立分配。
- **浏览器验收**：运行时/测试树 head `daf8164d8…` 运行 `scripts/verify-virtual-mesh-streaming-phasec.mjs --large-asset <citadel_1024.vgc> --eval-world <world_eval.vwp1>` → **78/78 PASS**（含 10M+ 96/32/36 MB 与 `evalWorld`；`evalRealWorld` 未运行故较 Phase E2 81 项少 3 项；`--eval-world` 单独运行为 33/33 PASS）：`evalWorld.gpuDecodedDedupe` 扩展为四流共享（`sharedVertices/sharedIndices/sharedPayload`、顶点流 393 块 2,012,160 B + idx/payload 470 块 1,925,120 B；usedBytes 省 3,937,280 B / 28.78%，uploadBytes 同样省 3,937,280 B / 28.81%、真实 GPU 回读 0 mismatch、`storedAssetLocal=true`、去重开关静态帧 0 px）；新增 `evalWorld.shaderTransformMatchesStatic`（流式着色器实例变换+四流共享 vs 静态整包 CPU 烘焙，同相机 `afcd4dd7…`，强差异 3,264 px / 0.2698% ≤ 0.5%）；`worldShared`/`worldIndependent`/`worldTextures` 基础场景全部 PASS（GPU 内容逐字节 0 mismatch、共享 vs 独立 arena 0 px）；10M+ 96 MB 收敛 2,394.1 ms、32/36 MB 预算 LOD 收敛 2,815.5/2,534.3 ms（0 淘汰）、32/36 vs 96 MB 强差异 2.0424%/1.7425%（相机 `f6d5859d…` 一致）；以上仅证明流式收敛、驱逐与资源节省回归通过，不外推整体渲染性能无回退。
- **证据绑定与内存/计数口径**：pinned report `meta.gitHead=daf8164d8f038527fa387701e188f1ef4d8b16bf`、`workingTreeDirty=false`；原最终 head `7626932de…` 相对 `daf8164d8` 仅 7 个 docs/benchmark 文件变化（运行时/测试树一致），本轮审核文档修复提交相对 `daf8164d8` 同样仅 docs/benchmark 变化；内存释放口径：共享池自有资源已释放（`residentPages=0`、`owners=0`、`usedBytes=13,312 B` 仅剩哑页块），设备侧剩余约 25.5 MB 由引擎 View 管线/绑定组缓存持有，整机无泄漏未由本次单次快照证明。
- **当前计数（Phase F 当轮历史读数，2026-12-22；当前含 Phase F-B Phase 2 见 §22）**：`vitest run packages/virtual-mesh` **58 文件（54 passed + 4 skipped 基准）/ 420 passed + 4 skipped（424）**（当轮）；全仓 `vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` **500 文件（496 passed + 4 skipped）/ 5,287 passed + 5 skipped**（含该无关 spec 单独 1 文件/25 条通过 → 全量 501 文件（497 passed + 4 skipped）/ 5,312 passed + 5 skipped（5,317））；覆盖率门禁通过（`virtual-mesh` 行 85.0 / 语句 83.2 / 分支 76.3 / 函数 88.9，文件 **79/84**；全局 70.5 / 62.0 / 64.3 / 71.4，精确值以 CI 实际 run 为准）；地板门禁通过。
- **覆盖缺口**：`VirtualMeshStreamingSetup`/`VirtualMeshRuntime` 的着色器 uniform/GPU 上传/绑定路径仍由 headless 浏览器验收覆盖（Node 单测覆盖纯函数 uniform 构建、CPU 参考与共享池布局/引用计数）；着色器 WGSL 生成不执行 GPU 指令（实际渲染正确性由 `evalWorld.shaderTransformMatchesStatic` 与 GPU 回读校验覆盖）；旋转/非均匀实例变换、流式逐记录 CPU 校验与 10M+ 跨机/移动端矩阵仍留后续（#1059/#1063/#1065）。

---

## 17. #1059 Phase F-A 跨资产引导前缀桥接测试（opt-in，2026-12-22）

- **新增单测**：`packages/virtual-mesh/test/bootstrapBridgePhaseF.spec.ts` 2 条——① `planWorldSliceSpans`：低延迟 maxGap=64 下 `crossAssetGapBridge` 返回 128 时合并 gap=160（`bridgeGapBytes=160`、`crossAssetBridgedSpans=1`、`crossAssetBridgedGapBytes=160`），`gap > maxGap+前缀` / 回调 0 / gap 未完整覆盖前缀均不合并；② `openVwp1StreamingWorld` 双 `small_16` 资产（pagesPerSlice=1、低延迟 gap=64、`bootstrapMergeMaxBytes=64 KiB`、请求全部页）：关闭桥接 5 次 Range / 77,894 B / `crossAssetSpans=0`；开启 `crossAssetBootstrapBridge` 后 4 次 Range（−1 / −20%）/ 87,588 B（+9,694 B = 引导前缀 9,601 + 对齐填充 93）/ `crossAssetSpans=1`、`crossAssetSlices=6`、`crossAssetFetches=1`、`worldCrossAssetBridgedSpans=1`、`worldCrossAssetBridgedGapBytes=9,694`，全部 206 / 0 failed、6 页 bit-exact；总字节增量精确等于 bridgedGapBytes。
- **回归**：`streamingPhaseB`/`streamingPhaseD`/`streamingPhaseE`/`streamingPhaseE2` 共 27 条通过（默认关闭桥接，行为/计数不变）。
- **浏览器 A/B**（Chrome 159 headless，1440×840，本机 Vite dev server；评估包 `world_eval.vwp1` 5,976,448 B，不入库，far 视角）：`?bootstrapBridge=0` 与 `?bootstrapBridge=1` 均 0 console/page/validation error，隐藏 HUD 后 `#webgpu` 截图 PNG 字节完全一致（sha256 `b7fbfef06111d6bd72560c647e03355e26b4ebca523551bd9b63852a3cfebe52`，200,940 B）→ 0 像素差异/无回归；该相机 slice 请求未满足「完整覆盖下一资产引导前缀」，两例 `worldCrossAssetSpans=0`（桥接触发由单测覆盖，不虚报浏览器命中）。证据：`ops/evidence/feng3d-vm-1059a-bootstrap-bridge/`（2 截图 + report.json，pinned 到 PR；**辅助证据：head 前采集，未绑定最终 head/干净树；docs-only 修复未重跑浏览器；仅作 0 error/画面无回归辅助，桥接触发由单测覆盖**）。
- **覆盖缺口**：opt-in 默认关闭，未默认启用；仅量化 small_16 小世界，未测大世界/跨机/移动端；未做跨 span 引导缓存持久复用；旋转/非均匀实例变换、GPU 多级页表/虚拟地址仍留后续。

## 18. #1060 Phase F-A 内嵌 VTCM / AVIF→VTC1 批量链路测试（2026-12-22）

- **新增单测**：`packages/virtual-mesh/test/worldPhaseF1060.spec.ts` 6 条——① VWP1 内嵌离线 VTCM 打包/解析/稀疏前缀/字节视图/损坏 CRC 拒绝 + 旧 `world_demo.vwp1` 无 mipCache 兼容；② `loadVirtualWorldAsset` 暴露 `textureMipCaches` 与 `stats.textureMipCacheCount/Bytes`（同偏移共享）；③ `createPbrMaterialFromVtc1Bytes({ mipCacheBytes })`：`pregen`/`auto` 均 `pregenHits=4`、`workerJobs=0`、`mainThreadBlockMs=0`、`syncFallbacks=0`、与 sync 模式 `gpuBytes` 相等；损坏内嵌缓存不抛错并回退（`pregenHits=3`）；④ `openVwp1StreamingWorld` 按需 Range 取回内嵌 VTCM（206、`textureMipCacheCount=1`、`Requests=1`、`Bytes` 匹配、`Failures=0`、二次 loadTexture 不再发 Range）；⑤ AVIF 批量工具 `inferAvifTextureDef` 语义/编码映射与 `applyConvertedTexturesToSpec` 名称/语义边界匹配（`pbr_orm` 不误匹配 `normal`，写 `mipCache:true`）；⑥ N1/N3：重复内容贴图共享 VTC1 blob 与 VTCM 偏移（`breakdown.mipCachesBytes` 只计唯一缓存、`textureOffsets` 偏移一致），流式并发 `loadTexture` 同偏移 in-flight 只发 1 次 VTCM Range（`textureMipCacheRequests=1`、两 id 共享缓存字节）。
- **回归**：`vwp1.spec.ts`、`textureWorkerPhaseE2.spec.ts`、`streamingPhaseC.spec.ts`、`streamingPhaseE2.spec.ts`、`formatPhaseCErrorPaths.spec.ts` 共 36 条通过；全仓（排除 `gateExitCodesRoster.spec.ts`）496 文件（492 passed + 4 skipped）/ 5,253 passed + 5 skipped，覆盖率门禁与 `coverage-by-package --check` 通过。
- **浏览器验收**（Chrome 159 headless，1440×840，本机 Vite dev server；临时生成的 AVIF 1K 世界，不入库）：`WorldDemo` 3 用例（`?bc=1&texdec=main`：`mip=pregen&streaming=0`、`mip=pregen&streaming=1`、`mip=auto&streaming=1`）全部 0 console/page/validation error；4 通道 BC 直传、`pregenHits=4`、`workerJobs=0`、`mainThreadBlockMs=0`、`pregenBytes=1,223,592`；流式 `textureMipCacheCount=4/Requests=4/Bytes=1,223,592/Failures=0`、`rangeRequests206=12/full200=0/failed=0`；三用例隐藏 HUD 后 `#webgpu` 截图 PNG 字节完全一致（sha256 `1a07e2f7fb96d21d6af644159106023c0125abc98a45ddd4e78cfb4186a4dd8a`，462,653 B）→ 0 像素差异；详见 [virtual-mesh-world.md](./virtual-mesh-world.md) §16.4 与 PR 证据（pinned `pr-screenshots`）。
- **覆盖缺口（Phase F-A 当轮历史口径）**：AVIF 解码工具需临时离线工具链，CI 默认不执行 AVIF 解码（离线工具单测覆盖语义/spec 匹配，真实 AVIF 批处理为本机证据）；**当轮** VWP1 AVIF 直存/ORM Cb-null 未做（后续已分别由 §20 VWP1 AVIF 直存与 §21 ORM Cb-null 固定金属度交付，当前状态以 §20/§21 与 [world.md](./virtual-mesh-world.md) §16.6/§16.7 为准）；浏览器验收使用本机 Vite，合并后公开预览链接另按 Pages 流程复验。

## 19. #1059 Phase F-B GPU 虚拟地址/多级页表 Phase 1 测试（2026-12-22）

- **新增单测**：`packages/virtual-mesh/test/virtualMemoryPhaseF.spec.ts` 12 条——① 常量/选项与非法输入（maxTables/rootPhysicalPage/VA 对齐与范围/physicalPage/flags）；② 映射/翻译/walk（页内偏移忽略、4 级索引一致、未映射 null 与逐级 present=false）；③ 重复映射抛错 + `remapPage` 更新 physicalPage/flags/generation 与 PTE 位编码；④ 稀疏高地址/48-bit 边界与 unmap 不回收空表；⑤ 跨页表边界按需分配（相邻页+0；2 MiB/1 GiB/512 GiB 分别 +1/+2/+3 表）；⑥ `maxTables` 护栏与原子性；⑦ `serializeTablePages` 确定性/大小/8 B PTE little-endian 布局与未映射槽全 0；⑧ unmap 清零 PTE 与重新映射（保留页表、generation 重置）；⑨ `rootPhysicalPage` 仅校验/记录不分配物理页 + stats；⑩ `dispose` 幂等与释放后操作抛错；⑪ generation 24-bit 回绕（`nextGeneration` 0xfffffe→0xffffff→0，`encodePteMeta` 序列化 PTE meta bit8–31 同步回绕，不跑 16,777,216 次）；⑫ `src/index.ts` 导出 smoke（从 barrel 导入 `createVirtualAddressSpace` 并验证映射/翻译/序列化）。
- **实现**：`packages/virtual-mesh/src/streaming/virtual-memory.ts`（工厂函数 `createVirtualAddressSpace`；4 KB 页/48-bit VA/4 级×9-bit 页表；PTE 8 B little-endian；`remapPage` Phase 1 已提供、`compact` 留 Phase 2；`rootPhysicalPage` 仅校验/记录；无 class/模块级副作用）；`src/index.ts` 导出。
- **文档/阶段**：设计见 [virtual-mesh-virtual-memory.md](./virtual-mesh-virtual-memory.md)（PR #1114 合并 `de629ec9`；Phase 1 已随 PR #1115 合并 master `eece23ea3`，后 #1116 merge `1feb7295`）；Phase 1 纯逻辑+单测完成；**Phase 2 GPU 页表 buffer/TSL/页池集成/浏览器证据与量化已由 §22 交付（opt-in，默认路径不替换）**；未改 ORM 默认、未改 VWP1/AVIF 文件；全仓计数见 §16（Phase F 当轮历史读数）与 §22（当前 Phase 2 读数）；exact-head CI 与全仓总数以 CI Linux 实际日志为准。

## 20. #1060 Phase F-B VWP1 AVIF 直存测试（2026-12-22）

- **新增单测**：`packages/virtual-mesh/test/worldAvifDirectPhaseF.spec.ts` **8 条**——① AVIF 容器元数据解析（ftyp 品牌/ispe 宽高/av1C，非法输入拒绝）；② `buildVwp1`/`verifyVwp1Structure`：AVIF encoding=4/manifest `avif` 摘要/major.minor=1.1，纯 VTC1 世界仍 minor=0 且无 avif 摘要，AVIF 与 mipCache 互斥拒绝；③ `parseVwp1`/`parseVwp1Prefix` 暴露 encoding=4/avif 摘要，稀疏前缀不读 blob 仍校验摘要一致性；④ `decodeAvifTexture`：注入解码 RGBA8 → RAW_RGBA8 合成 decoded（semantic/colorSpace 保留）、尺寸不一致拒绝、失败 1×1 占位、Node 无 decodeAvif 报错；⑤ `loadVirtualWorldAsset`：AVIF 世界注入 decodeAvif 解码、`textureAvifDirectCount/Requests/Bytes/Failures` 统计、失败回退占位不抛错、`textureDecodeSource='main'` 且 `textureMainThreadDecodeMs ≥ textureAvifDirectDecodeMs`（失败路径同样置 main）；⑥ `world-streaming` Range 取回 AVIF 并注入解码（rangePlan 含 AVIF 条目、统计、失败占位、`textureDecodeSource='main'`/`textureMainThreadDecodeMs=textureAvifDirectDecodeMs`）、`createPbrMaterialFromVtc1Bytes` AVIF 字节自动回退 `decodedTextures` RGBA8 并标记 `source=decoded`；⑦ C-5 负向：篡改 manifest `avif` 摘要（width 1024→1012，重算 manifest/header CRC）后 `verifyVwp1Structure` 报「avif 宽高与表不一致」、`parseVwp1` 抛「manifest AVIF 摘要与二进制条目不一致」；⑧ C-5 负向：minor 与 AVIF 条目存在性不一致（AVIF 世界 minor=0 / 纯 VTC1 世界 minor=1，均重算 header CRC）后 `verifyVwp1Structure` 报 `header minor` 错误、`parseVwp1` 分别抛次版本与 AVIF 存在性不一致错误。
- **实现**：`tools/vgm-offline/avif-vwp1-meta.mjs`（AVIF 容器最小解析）；`vwp1-codec.mjs`（AVIF encoding=4/manifest avif 摘要/minor=1/与 mipCache 互斥/AVIF 容器校验）；`pack-vwp1.mjs`（`format:'avif'`/`avif`/`--avif-direct`）；`vwp1-format.ts`（minor≤1/encoding=4/manifest 摘要必填且与二进制一致/ftyp 品牌/与 mipCache 互斥）；`format/avif-direct.ts`（decodeAvifTexture/createFallback/合成 VTC1DecodedTexture）；`virtual-world-loader.ts`/`world-streaming.ts`（AVIF 分支 Range/解码/统计/失败占位、注入 `decodeAvif`、`textureDecodeSource='main'` 且 AVIF 解码耗时计入 `textureAvifDirectDecodeMs`/`textureMainThreadDecodeMs`；`mainThreadBlockMs=0` 仅 VTC1 mip Worker 指标、不代表 AVIF 解码零耗时）；`VirtualMeshWorldDemo.ts` 透传统计；详见 [world.md](./virtual-mesh-world.md) §16.7 与 [virtual-mesh-avif-vwp1.md](./virtual-mesh-avif-vwp1.md)。
- **限制/剩余**：默认仍 VTC1+VTCM（AVIF 直存显式 opt-in）；运行时当前用既有 `createImageBitmap` + Canvas2D 路径（未用 ImageDecoder，可作为后续优化）；AVIF 解码为 RGBA8 上传（1K 4 贴图约 22.37 MB GPU 显存 vs BC 4.89 MB，约 4.57×）；`gpuDirectChannels/gpuBytes` 仅统计压缩直传，AVIF RGBA8 路径不计入压缩 gpuBytes；浏览器三用例/量化/证据与 CI 见 PR；未 npm publish/未推 tag/不改许可。

## 21. #212 ORM Cb-null 固定金属度测试（2026-12-22）

- **新增单测**：`packages/virtual-mesh/test/ormCbNullMetalness.spec.ts` 8 条——① avif-set 工具：ORM Cb-null 推断 BC5_RG/写 spec `ormCbNull`+材质 `metallicFactor` 默认/每材质覆盖/非法值拒绝；② VTC1 ORM BC5_RG 两通道保留 AO/roughness、B（metalness）=0；③ `buildVwp1`/`verifyVwp1Structure`：Cb-null ORM 默认 metalness=0/覆盖 0.65/manifest `ormCbNull` 标记，RGB ORM 默认 1 且无标记，`parseVwp1` 一致；④ 校验拒绝：`ormCbNull` 标记不一致、`metallicFactor` 越界（1.2/-0.1）、ORM 非法 encoding（RAW_RGBA8）；⑤ 运行时材质：`createPbrMaterialFromTextures`/`createPbrMaterialFromVtc1Bytes` 检测 BC5_RG ORM 为固定金属度（默认 0/覆盖/越界 clamp）、`buildPbrUniformValues.params4.z=1` 与 `params[0]`=scalar，RGB ORM 旧行为不变，Cb-null ORM GPU 字节更小（BC5_RG 少约 1/3）；⑥ pack-vwp1 CLI：`--metalness` 仅作用于 Cb-null/BC5_RG 缺省材质（RGB ORM 缺省仍 1）、显式覆盖优先、非法值拒绝；⑦ verify 篡改负向：篡改二进制 ORM encoding/manifest 不一致、metallicFactor 不一致、材质贴图引用不一致均拒绝（校验真正执行）；⑧ avif-set RGB 重转清除残留 `ormCbNull`（先 Cb-null 后 RGB）。
- **实现**：`avif-set-to-vtc1.mjs`（`--orm-cb-null`/`--metalness`、`parseMetalnessValue`、spec 写 `ormCbNull`/材质 `metallicFactor`）；`pack-vwp1.mjs --metalness`（仅对 Cb-null/BC5_RG ORM 材质缺省生效）+ `vwp1-codec.mjs`（Cb-null 由 VTC1 encoding/semantic 判定，ORM 仅允许 BC4X3_RGB/BC5_RG，manifest `ormCbNull`/材质贴图引用/metallicFactor 按索引与二进制校验一致，RGB 默认仍 1、旧包字节不变）；`avif-set-to-vtc1` RGB 重转清理残留 `ormCbNull`；`VirtualMeshPbr.ts`/`VirtualMeshTextureLoader.ts`（`ormFixedMetalness` + 默认 0/覆盖 clamp）；`shaders/tsl/pbr.ts`（params4.z 固定金属度分支）；详见 [virtual-mesh-world.md](./virtual-mesh-world.md) §16.6。
- **限制**：Cb-null 固定金属度为 opt-in（默认 RGB ORM 不变），无逐像素 metalness（金属/非金属混合与锈蚀细节丢失）；1K 样本 metalness B 均值 0.64 / 71.67% 像素 >0.1，视觉非无损；ORM Cb-null 仅显式启用；未 npm publish/未推 tag；文档计数以合并后实测/CI 为准（本机合并后 58 文件/420+4，CI 以 exact-head 日志为准）。

## 22. #1059 Phase F-B Phase 2 GPU 虚拟地址/多级页表 GPU 集成测试（opt-in，2026-12-22）

- **新增单测（2 文件 / 19 条）**：
  - `packages/virtual-mesh/test/virtualMemoryGpuPhaseF.spec.ts` **10 条**：布局常量/选项/缓冲上限/无设备 CPU 回退；fake GPUDevice 真实页表缓冲创建/首同步全量/增量只写变化页表页/释放销毁；PTE 8 B 与 Phase 1 `serializeTablePages`/`walk` 一致；`decodeGpuPageTableLookup` 与 Phase 1 translate/walk 一致（稀疏高地址/48-bit/页内偏移/未映射/flags/generation/损坏页表越界/词缓冲不足）；generation 更新/stale 镜像/重新映射重置；`maxTables` 原子护栏；TSL 查表着色器确定性/3 storage+1 uniform/4 级展开/越界保护/反射/workgroupSize；请求打包/结果解码语义；`runGpuPageTableLookup` 宿主全链路（fake compute 模拟 shader：预热/repeats/回读/计时/编译错误/输入校验）；`src/index.ts` 导出 smoke。
  - `packages/virtual-mesh/test/virtualMemoryPoolPhaseF.spec.ts` **9 条**：选项校验/无设备 CPU 回退/VA→物理页槽→共享页池布局映射/安装淘汰/CPU 查表；共享页池 64 KiB 预算 LRU 压力 7 页安装触发淘汰（映射集合=驻留集合、物理页槽复用、页表同步对账）；reconcile 漂移修复（漏挂载/漏淘汰/布局不一致/重装复用 VA 与 epoch）；feedback ring 触达统计与 ghost bypass 不产生映射/`ghostAncestorsMapped` 暴露；remap PTE generation++/mappingEpoch/isStale 四类原因/未映射 remap 拒绝/重装 generation 重置；`autoUpload=false` 手动 sync/无 GPU `verifyGpuLookup` 显式回退/页表上限优雅降级；物理页槽上限/VA 耗尽降级 + fake GPUDevice 页表缓冲生命周期 + `verifyGpuLookup` 全链路（fake compute）与篡改缓冲检出不一致；真实 `createVirtualMeshStreamingController` pump 的 feedback/ghost 钩子接线；导出 smoke。
- **实现**：新增 `src/GPU/virtual-page-table.ts`（GPU 页表 storage buffer 布局/增量上传/CPU 镜像/查表纯函数）、`src/GPU/virtual-page-table-lookup.ts`（真实 GPU compute 查表运行器/打包/解码/计时）、`src/GPU/virtual-memory-pool.ts`（共享 GPU 页池 VA/页表桥接，opt-in，页槽/LRU/ghost/feedback/generation/reconcile/降级）、`src/shaders/tsl/virtualMemory.ts`（TSL 查表 compute 着色器）；`src/streaming/streaming-controller.ts` 新增可选 `onFeedbackApplied/onGhostBypass` 回调（默认不调用）；`src/logic/VirtualMeshStreamingSetup.ts` / `src/data/VirtualMeshStreaming.ts` opt-in 接线与统计；`VirtualMeshWorldDemo.ts` `?vm=1` 与 `window.__vmWorld` 验收入口；`scripts/verify-virtual-mesh-virtual-memory-phase2.mjs` 浏览器 A/B 脚本；`scripts/test/virtualMemoryPhase2Verify.spec.ts` **3 条**验收脚本回归（请求失败必须使 `zeroErrors` 与独立 `zeroRequestFailures` 检查同时失败）；**未修改** Phase 1 `streaming/virtual-memory.ts` 与既有测试、未改 ORM/AVIF/VWP1/PR #1120 TSL 文件；未 npm publish/未推 tag。
- **浏览器/证据**：最终 clean head（`gitHead`/`workingTreeDirty=false`，采集时 `git status --porcelain --untracked-files=all` 为空）Chrome headless 真实 WebGPU，同世界包 `world_demo.vwp1` A/B：`?streaming=1&bc=1` vs `?streaming=1&bc=1&vm=1`，**43/43 checks PASS**（含 `zeroRequestFailures` 独立失败请求检查）：截图 297,471 B/sha256 `c357f8a9…` 两用例完全一致（逐像素差异 0/1,209,600）、0 console/page/validation/requestFailed error；设备 `bufferMemory` 差值 **262,144 B** = 页表缓冲容量（64×4096），共享页池 `gpuBufferBytes` 两用例均 **8,383,488 B** 未复制显存；页表实际 4 表 16,384 B、同步 5 次/写 8 页表页/32,768 B、映射页 5=驻留页 5（3 owners）、reconcile 漂移 0、`errors=0`；CPU 镜像 11 检查 0 mismatch、真实 GPU 查表回读 262,144 B 0 mismatch、8 查询（6 valid/2 unmapped）0 mismatch、generation 5 页 0 mismatch、编译 0 error；查表耗时 16,384×4（多次采集范围）：GPU 2.5–4.5 ms（≈35–75 ns/query）+ 回读 1.5–5.0 ms vs CPU translate 5.0–11.0 ms（≈90–170 ns/query，GPU 约 1.2–4.0×）；稳态帧 off/on p50 16.4–17.0/p95 16.5–20.0 ms（逐次精确值见 pinned report）；`workerJobs` 世界 4/贴图 mip 4，`mainThreadBlockMs` 全 0；dispose 后页表/页池自有资源释放且无新 error；pinned 证据 `pr-screenshots@1af4543/1059h/`（report.json / vm-off.png / vm-on.png / README.md / manifest.json）；复现命令 `node scripts/verify-virtual-mesh-virtual-memory-phase2.mjs --out tmp/vm-phase2-browser --port 3057`。
- **当前计数（本机实测，2026-12-22，含本批 +2 文件 +19 条）**：`vitest run packages/virtual-mesh` **60 文件（56 passed + 4 skipped 基准）/ 439 passed + 4 skipped（443）**；全仓 `vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` **502 文件（498 passed + 4 skipped）/ 5,306 passed + 5 skipped（5,311）**（含该无关 spec 单独 1 文件/25 条通过 → 全量 503 文件（499 passed + 4 skipped）/ 5,331 passed + 5 skipped（5,336））；`virtual-mesh` 覆盖率 行 **85.3** / 语句 **83.6** / 分支 **76.5** / 函数 **89.1**（文件 **83/88**），全局 70.7 / 62.2 / 64.4 / 71.7；`coverage-by-package-floors` 与 `coverage-by-package --check` 通过；本地 `check-coverage-inflation` 出现既有 `packages/ui/src/text/TextMetrics.ts` 受 worker 分布的偶发候选（与本次虚拟几何改动无关），CI exact-head 以实际日志为准。
- **收益结论/限制/回滚**：opt-in 不替换默认路径（默认共享页池无查表成本；额外 256 KiB 元数据与页表写入未见稳态帧时间收益；WebGPU 物理绑定未解除）；`compact()` 空页表回收未做、物理页槽/页表容量固定上限、渲染 fetch 未改页表间接寻址、单机单次采集非跨 GPU 矩阵、实时世界未触发 remap（generation 由单测覆盖）；回滚只需不传 `virtualMemory`/不加 `?vm=1` 或移除本批新增文件与可选接线；详见 [virtual-mesh-virtual-memory.md](./virtual-mesh-virtual-memory.md) §6/§7 与 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.8。
