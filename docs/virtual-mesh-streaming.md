# 虚拟几何流式加载与页缓存（M2 #1059 Phase A + Phase B）

> 现状：✅ **Phase A + B + C + D 主体已落地（#1059 仍 OPEN，剩余见 §10）；本分支已合入 master #1102 渲染冲刺 A（GTAO/2048² 阴影/真实 PBR+AVIF）与 #1101 流式 Phase D，双方增量均保留**。Phase A：HTTP Range 206 分片引导/切片、Worker 解码池、GPU 页池/LRU 淘汰/feedback ring、页级 DAG 驻留、静态回退、可重复 demo/测试/量化。**Phase B 新增**：VWP1 多资产/世界包并发 Range 流式（世界前缀/资产引导/slice/贴图世界绝对偏移 206、并发调度/取消/错误隔离/回退、`VirtualMeshWorldDemo ?streaming=1`）、跨资产共享 4 KB 块 arena/页池（`SharedPageArena`/`SharedPagePool`：块分配/合并/LRU/引用计数/回收 + 量化）、多资产多实例页级 DAG 驻留（多根/去重/引用计数/释放）、ghost-ancestor bypass（`planResidencyWithGhostBypass`/`GhostAncestorTracker`/控制器统计）、feedback 回读降频（`fixed`/`adaptive` + 空闲退避，量化回读开销 vs 需求发现延迟）、**10M+ `citadel_1024` 真实浏览器实测**（96 MB 收敛 / 32 MB 压力预算）与主站 Pages Range 206 复核。剩余 Phase C：跨 runtime 统一 GPU 4 KB 缓冲区偏移装配（当前共享池为逻辑分配/回收/引用计数 + 回调注入，GPU 侧仍每 runtime 独立 arena）、大场景默认 feedback ring 容量自适应/截断检测、32 MB 低预算准入控制与 churn 抑制、世界贴图并行 Range、跨 GPU/移动端矩阵等。
>
> **Phase C 新增（2026-12-17，本批交付主体）**：① 跨 runtime 统一 GPU 4 KB 页池（`GPU/shared-gpu-page-pool.ts`：`createSharedGpuPagePool` / `recommendSharedGpuStreamShares` / `createSharedGpuPagePoolAdapter`，单组 GPUBuffer 由多 runtime 共享 + 块偏移装配 `vertBase/indexBaseWord` + 真实 GPU 内容回读校验 + 独立 arena 回退）；② feedback ring 场景规模自适应/上限/截断检测/自动扩容/CPU 需求并集（默认 `nextPow2(totalClusters*0.125)` 夹在 `[min, 65536]`，容量 `min(max, nextPow2(totalClusters))`）；③ 低预算准入/背压/可见集保护（`admissionControl`；32 MB 压力 10M+ 实测淘汰 −99.61%、Range 请求 −93.68%、如实未收敛）；④ 共享 Worker 解码池（`createSharedWorkerDecodePool` / `bindAsset` / 多资产 `assetId` 协议）与 Worker 不可用回退；⑤ 世界贴图并行 Range（`textureConcurrency` 默认 4，`texConcurrency=1` 回退）；⑥ `streamingPhaseC.spec.ts` 9 条 + 默认 skip 基准 spec、`verify-virtual-mesh-streaming-phasec.mjs` **42/42 PASS**（含 10M+ 自适应 ring 96 MB 收敛 + 32 MB 准入对照）、`bench-virtual-mesh-streaming-phasec.mjs` 与证据 `docs/benchmarks/1059c-*`。详见 §9.2；Phase C 未覆盖项（更深 GPU 虚拟地址/虚拟显存/跨 GPU·移动端矩阵/Worker 内 fetch/多段合并 Range 等）见 §10，**#1059 保持 OPEN**。
>
> **Phase D 新增（2026-12-17，本批交付主体）**：① **Worker 内 fetch + 多段合并 Range**（`fetch-decode-slices` / `decoded-fetched-slices` 协议与 `probeFetch` 能力握手；Worker 复用同一 `createHttpRangeSource` + `decodeVgcSliceRange`；`planSliceSpans`/`fetchSliceBundle` 合并相邻/近邻 slice；主线程拉取/解码保留为回退；`workerFetch` 运行期默认开、低层 loader 默认关、回退计数可证）；② **预算感知 LOD / 阈值降级**（`budgetLod` + CPU 参考需求估算：紧预算下自动求最小误差阈值倍率使选层需求页数 ≤ 容量 90%，等下一帧反馈后再准入/请求；`citadel_1024` 32 MB 由「需求约 1,290 页 > 465 槽未收敛」变为 **约 1.3–1.7 s 收敛、0 淘汰、Range 64 次、wire 7.92 MB**；36 MB 约 1.3–1.7 s 收敛、0 淘汰、约 68–69 次、约 8.2–8.3 MB；与 96 MB 静止帧强差异约 2%（精确值以 pinned report 为准））；③ `streamingPhaseD.spec.ts` 5 条 + `verify-virtual-mesh-streaming-phasec.mjs` **63/63 PASS**（含 Phase C 回归 + 10M+ 96/32/36 MB 对照 + 画质静态帧对比）、`docs/benchmarks/1059d-streaming-phased-browser.json` / `.csv`。详见 §9.3；剩余（更深 GPU 虚拟地址/显存、同资产不同变换去重、真实素材/AVIF 默认、跨 GPU·移动端矩阵等）见 §10，**#1059 保持 OPEN**。
>
> **Phase E2 新增（2026-12-18，世界/流式最后缺口对齐；Phase E2 历史快照，当前口径见 Phase F）**：① **浏览器世界运行时接入世界级 planner**：`streaming/world-page-scheduler.ts` 聚合各 runtime/控制器页请求（批窗口默认 4 ms）→ `world.fetchDecodePages` / `planWorldSliceSpans`，控制器支持注入 `fetchDecodePages`（WorldDemo `?worldPlanner=0` 回退 `asset.fetchDecodePages`）；② **跨资产 span + 资产引导合并**：`planWorldSliceSpans` 支持跨资产相邻 span 合并（按 `segments` 切分并路由各资产 Worker 解码，`prefetch` 跳过重复 Range），小世界资产引导一次 Range 取回（`bootstrapMergeMaxBytes`，WorldDemo 默认 64 KiB）；③ **同资产不同变换 GPU 解码流去重**：共享 GPU 池 `dedupeDecodedStreams` + `sharedGpuDecodedShareKey` 使 indices/payload 跨实例复用块与上传（refcount 释放），vertexPos/vertexNormal 仍按实例独立（`?dedupeDecoded=0` 回退）；④ 浏览器验收 `verify-virtual-mesh-streaming-phasec.mjs` **81/81 PASS**（净增 6 项：worldPlannerRuntime、assetBootstrapMerge、evalWorld.worldPlannerRuntime/Fallback/RuntimeCompare、gpuDecodedDedupe）；详见 §9.5，**#1059/#1060 保持 OPEN**。
>
> **Phase F 新增（2026-12-22，跨变换实例共享 / 上批剩余核心）**：① **着色器侧实例变换分离**：`vmRenderUniformsStruct`/`vmShadowUniformsStruct`/`vmTriCullUniformsStruct`/`vmVisResolveUniformsStruct` 增加 `instanceTransform: vec4`（xyz 平移 + w 均匀缩放；缺省 `0,0,0,1`），`material`/`pbr`/`shadow`/`visibility(depth+vis+resolve)`/`triCull` 统一按 `worldPos = localPos * (modelScale * instanceScale) + translation` 还原世界坐标；流式 `VirtualMeshStreamingSetup` 不再把实例变换烘焙进 `vertexPos`（簇球/误差仍按实例变换，cull/LOD 不变）；② **四流 GPU 共享**：`dedupeDecodedStreams` 扩展到 vertexPos/vertexNormal/indices/payload（布局 `sharedVertices/sharedIndices/sharedPayload`、引用计数淘汰释放；新增统计 `sharedStreamVertexBlocksSaved/sharedStreamVertexBytesSaved`），`?dedupeDecoded=0` 回退；③ 评估世界包 A/B：共享 GPU 池 usedBytes **13,678,592 → 9,741,312 B（省 3,937,280 B / 28.78%）**、uploadBytes **13,665,280 → 9,728,000 B（同样省 3,937,280 B / 28.81%）**，`citadel_128#0/#1` 根页四流共用块（`vertexBlockStart=1/vertBase=256/indexBlockStart=1/payloadBlockStart=1`，第二实例 `byteSize=0`）、真实 GPU 回读 0 mismatch、去重开关静态帧强差异 **0 px**；流式（着色器实例变换+四流共享）vs 静态整包（CPU 烘焙实例变换）同相机恢复 **强差异 0.2698%（3,264 px，meanAbsDiff 0.3986）**、0 error；④ 浏览器验收 `verify-virtual-mesh-streaming-phasec.mjs --large-asset --eval-world` 最终 clean head **78/78 PASS**（含 10M+ 96/32/36 MB 回归与 `evalWorld`；`evalRealWorld` 未运行故较 Phase E2 81 少 3 项；新增 `evalWorld.shaderTransformMatchesStatic` 并加强 `gpuDecodedDedupe` 四流/内容/0-px 断言）；新增 `crossTransformSharing.spec.ts` 4 条 + 更新 `streamingPhaseE2.spec.ts` 四流断言；详见 §9.6，**#1059/#1060 保持 OPEN**。
>
> 关联 issue：[feng3d-labs/feng3d#1059](https://github.com/feng3d-labs/feng3d/issues/1059)（M2 里程碑 #11）；契约输入：[virtual-mesh-codec.md](./virtual-mesh-codec.md)（VGC1 v1.0/v1.1，本批未改格式）、[virtual-mesh-world.md](./virtual-mesh-world.md)（VWP1/VTC1，#1060 Phase B）、[virtual-mesh-runtime.md](./virtual-mesh-runtime.md)（M1 运行时）、[virtual-mesh-tests.md](./virtual-mesh-tests.md)（测试清单）。
>
> 量化数字：Phase A 为 2026-12-17 本机单次 headless 验收（[benchmarks/1059-streaming-bench.json](./benchmarks/1059-streaming-bench.json) / [.csv](./benchmarks/1059-streaming-bench.csv)）；Phase B 为 2026-12-17 本机 headless Chrome 159（[benchmarks/1059b-streaming-phaseb-browser.json](./benchmarks/1059b-streaming-phaseb-browser.json)）与 Node 22 基准（[benchmarks/1059b-streaming-phaseb.json](./benchmarks/1059b-streaming-phaseb.json) / [.csv](./benchmarks/1059b-streaming-phaseb.csv)）；Phase D 为 2026-12-17 本机 headless Chrome 159（[benchmarks/1059d-streaming-phased-browser.json](./benchmarks/1059d-streaming-phased-browser.json) / [.csv](./benchmarks/1059d-streaming-phased.csv)）。

## 1. 目标、范围与非目标

**目标（#1059 正文）**：让虚拟几何资产支持按需流式加载：HTTP Range 分片 + Web Worker 解码 + GPU 页池/淘汰/反馈，在有限显存预算内浏览超大场景。

**本批已交付（Phase A 最小闭环）**

| 能力 | 实现位置 | 说明 |
|---|---|---|
| 静态资产分片托管 + HTTP Range 206 | `tools/vgm-offline/range-server.mjs`、`packages/feng3d/examples/vite.config.ts`（dev/preview 中间件）、`packages/virtual-mesh/src/streaming/range-source.ts`、`slice-source.ts` | VGC1 v1.0 分片/页/索引契约**未改**；新增兼容引导入口 `parseVgcBootstrapHeader` / `getVgcBootstrapEnd` / `parseVgcStreaming(prefix, fileBytes)`（`vgc-format.ts`）；支持 `Range: bytes=` 与确定性 `?r=start-end`；206/Content-Range/416/200 整包回退/重试/超时/取消与请求日志 |
| Worker 解码池 | `streaming/worker-protocol.ts`、`decode-worker-runtime.ts`、`decode-worker.ts`、`worker-decode-pool.ts` | Web Worker 内复用运行时 `decodeVgcSliceRange`/`decodeVgcRootPage`（同一实现 → 与整包解码 bit-exact）；池大小/队列/取消（在途取消终止 Worker 并重建）/错误传播/主线程降级；统计 Worker 内解码耗时、往返耗时、主线程阻塞耗时 |
| GPU 页池 / 驻留 / 淘汰 / 反馈 | `GPU/streaming-page-pool.ts`、`GPU/page-unpack.ts`、`shaders/tsl/feedback.ts`、`logic/VirtualMeshStreamingSetup.ts`、`streaming/feedback-ring.ts`、`streaming/streaming-controller.ts` | 页粒度有界槽位（`memoryBudgetMB` → 槽位数）、根页 pinned 常驻、确定性 LRU 淘汰（按 feedback 时间戳/安装序）、GPU feedback ring compute pass（reset 清零 + 选中簇 → pageId+1 写入 ring，ringSize 默认 ≤2048）+ 异步回读（`webgpu.readBuffer`）+ CPU 参考兜底 |
| 页粒度解包 + 页缓存 | `GPU/page-unpack.ts`、`streaming/page-cache.ts` | 单页 VMZ8 载荷解包（与 `buildGeometryBuffers` 逐字节一致断言）；解码页载荷 LRU 缓存（默认 8 MiB；0 禁用）与 slice 字节 LRU 缓存（默认 4 MiB） |
| DAG 驻留 | `streaming/dag-residency.ts` | 由簇/组元数据构建页级父子 DAG；选层结果 → 仅请求选中簇所在页（最小必要集，不拉未选中兄弟/子页）；可选父页闭包（粗 LOD 优先）；`maxPages` 预算截断；根页常驻 |
| 无缝切换与回退 | `logic/VirtualMeshRuntime.ts`（`CreateVirtualMeshRuntimeOptions.streaming`） | 流式模式开关/配置；非 VGC1 资产、服务端不支持 Range（200 整包）、流式错误 → 回退现有 `loadVirtualMeshAsset` 整包静态加载（保留 `assetSha256`/基线/静态网格切换）；静态路径保持默认不变 |
| 可重复 demo 与量化 | `packages/feng3d/examples/src/renderer/VirtualMeshStreamingDemo.{html,ts}`、`scripts/virtual-mesh-streaming-demo.mjs` | Vite dev/preview 中间件按需由 `citadel_128.vgm` 编码 `citadel_128.vgc`（构建时 emit ≤8 MiB 资产）；示例页 HUD + `window.__vmStream` API；验收脚本 28 项检查（headless Chrome，截图 + JSON/CSV 量化） |
| 测试 | `packages/virtual-mesh/test/streaming*.spec.ts`（Phase A 8 文件 / 36 条 + Phase B `streamingPhaseB.spec.ts` 12 条 + 默认 skip 基准 `streamingPhaseBBench.spec.ts`） | 见 §7 与 [virtual-mesh-tests.md](./virtual-mesh-tests.md) |

**Phase B 已交付（#1059 Phase B 主体，最小高价值闭环）**

| 能力 | 实现位置 | 说明 |
|---|---|---|
| VWP1 多资产/世界包并发 Range 流式 | `streaming/world-streaming.ts`、`world/vwp1-format.ts`（新增 `parseVwp1Header`）、`streaming/slice-source.ts`（自定义 slice 绝对区间）、`streaming/streaming-loader.ts`（抽出 `createVgcStreamingAssetFromVgc` 供单文件与 VWP1 内嵌资产复用） | 世界前缀 2 次 Range → `parseVwp1Prefix`；逐资产 Header 256 B + 引导前缀 Range → `parseVgcStreaming` → 复用 Phase A `VgcStreamingAsset`（Worker/页缓存/DAG）；slice 世界绝对偏移 = `asset.offset + slice.byteOffset`；贴图 VTC1 表项世界绝对偏移按需 Range + `decodeVtc1`；`openVwp1StreamingWorld` 并发打开资产（`isolateAssetErrors` 隔离单资产失败）/ `fetchDecodePages` 跨资产按 slice 并发调度（`maxConcurrentSlices`）/ `cancelAsset`/`cancelAll`/`rangePlan()`/`rangeLog()`/`stats()`；200 整包 → `fallback range-unsupported`、非 VWP1 → `not-vwp1` |
| 跨资产共享 4 KB 块 arena/页池 | `GPU/shared-page-arena.ts`、`GPU/shared-page-pool.ts` | 4096 B 块 best-fit 连续分配 + 释放合并（coalesce）+ 碎片/峰值统计；页键 `assetId#pageId`，按实际页字节（解码载荷 + 解包渲染数据）向上取整分块；统一预算跨资产/跨实例；LRU 淘汰跳过 pinned/被引用/受保护页；`acquire`/`acquirePages`/`releaseOwner` 多实例引用计数与回收、`sharedPageHits`；每资产统计与量化收益（§5.5/§8） |
| 多资产多实例页级 DAG 驻留 | `streaming/multi-asset-residency.ts` | 每资产注册 DAG；多实例选层计划合并为页键去重多根请求计划；`refCount`/`sharedPages`/`extraRefsSaved` 量化重复驻留节省；`removeInstance` 返回引用归零页键（根页作为多根常驻不随实例释放）；可叠加 ghost bypass |
| ghost-ancestor bypass | `streaming/dag-residency.ts`（`computeGhostAncestorBypass`/`planResidencyWithGhostBypass`/`createGhostAncestorTracker`）、`streaming/streaming-controller.ts`（`ghostAncestorBypass` 选项与统计） | 父/祖先缺失时子页仍进入计划（`blockedPages` 恒空、非阻塞、不强制拉取祖先）；统计旁路祖先/边/最大深度；tracker 在祖先被淘汰时标记 ghost 且后代保持驻留、祖先回归清除 ghost；控制器统计 `ghostBypassFrames/ghostAncestorsSkipped/ghostBypassedPages/ghostBypassedEdges/ghostBypassActivations/ghostMaxDepth` |
| feedback 回读降频 | `streaming/feedback-throttle.ts`、`streaming/streaming-controller.ts`（`feedbackThrottle` 选项、`feedbackSkippedReads` 等统计） | `fixed`/`adaptive`：按回读耗时与空读自适应调整间隔（`minIntervalFrames..maxIntervalFrames`、`targetReadMs`、`growFactor`、`idleBackoff`）；`notifyActivity` 可复位；控制器暴露有效间隔/跳过帧数/空读跳过/自适应增减/平均回读耗时；`StreamingDemo ?feedbackThrottle=adaptive` |
| 世界示例流式集成 | `packages/feng3d/examples/src/renderer/VirtualMeshWorldDemo.ts`、`VirtualMeshStreamingDemo.ts`、`VirtualMeshRuntime.ts`（`streamingAsset` 预打开资产钩子）、`VirtualMeshStreamingSetup.ts`（`instanceTransform` 流式实例平移+均匀缩放、`ghostAncestorBypass`/`feedbackThrottle` 透传） | `WorldDemo ?streaming=1&budget=&workers=&feedbackInterval=&feedbackThrottle=adaptive`：3 资产/4 贴图/3 实例全部 VWP1 世界绝对偏移 Range 206，每实例 `streamingAsset` + `instanceTransform` 流式运行时；`window.__vmWorld.getStreamingSnapshot()/waitStreamingConverged()`；**流式画质开关（#1061/#1059 后续）**：`?streaming=1` 与静态共用 `WORLD_SCENE_OPTIONS`（`shadows/postProcess/triangleCulling`），`?streaming=1&shadows=1&tricull=1` 下阴影/逐三角形剔除/PBR 均实际生效（`getRuntimeStates()` 回读 GPU 统计；流式 `verifyTriangleCulling()` CPU 参考边界见 `virtual-mesh-world.md` §5.3）；默认静态路径与 `StreamingDemo` 既有参数/语义保持不变；`StreamingDemo` 新增 `?feedbackThrottle=adaptive`、`?ghost=0|1`、`?ringSize=` |
| 流式画质开关回归（#1061/#1059 后续） | `packages/feng3d/examples/src/renderer/VirtualMeshWorldDemo.ts`（`WORLD_SCENE_OPTIONS`/`getRuntimeStates()`）、`scripts/verify-virtual-mesh-streaming-phaseb.mjs` 场景 A2 | `?streaming=1&shadows=1&tricull=1` 三 runtime 生效：`shadow.enabled=true`（1024²）、`triCull.inputTriangles/visibleTriangles` = 2,688→1,128 / 12→8 / 127→127、`drawArgs=[3,visible,0,0]`、`overflow=0`；流式阴影开/关画面强差异 0.735%、与静态同参数强差异 0.266%（阈值内）；流式收敛 `[true,true,true]`、0 error；本地无 10M+ 资产 35/35 PASS（含 10M+ 52/52） |
| 10M+ 浏览器实测与 Range | `scripts/verify-virtual-mesh-streaming-phaseb.mjs`、`docs/benchmarks/1059b-streaming-phaseb-browser.json`、`scripts/bench-virtual-mesh-streaming-phaseb.mjs` | 本地已有 `citadel_1024.vgc`（62,818,296 B / sha256 `d003add9…`，12,582,912 源三角 / 11,708 页 / 2,927 slice，VGC1 v1.1 VMR3；临时复制测后删除、不入库）headless Chrome WebGPU：96 MB 预算收敛（1.86 s、482 Range 全部 206、15.39 MB wire、93.0% 命中、主线程解码 0 ms）、32 MB 压力预算（465/465 槽、16,643 淘汰、13,500 deferred、未收敛如实记录）；主站 Pages VGC/VWP1 Range 206 复核（§8） |
| 测试/基准/文档 | `test/streamingPhaseB.spec.ts`（12 条）、`test/streamingPhaseBBench.spec.ts`（默认 skip）、`docs/benchmarks/1059b-*`、本文 | 共享 arena/页池/引用计数/LRU/回收、ghost bypass/tracker、feedback 降频、多资产 DAG、VWP1 并发 Range/错误隔离/取消/回退、控制器集成；§7/§8 |

**非目标 / 留待后续（Phase C 及后续 issue）**

- **跨 runtime 统一 GPU 4 KB 缓冲区装配**：Phase B 交付共享 4 KB 块 arena/页池逻辑（分配/回收/LRU/引用计数/统计 + 上传/淘汰回调注入）与确定性测试/量化；多 runtime 共享同一组 GPU vertexPos/vertexNormal/indices/payload 缓冲区的块偏移装配（替代每 runtime 独立预分配 arena）留 Phase C；当前 GPU 侧仍为每资产/每实例独立 arena（世界 3 实例 3 runtime）。
- **大场景 feedback ring 截断/自适应**：`feedbackRingSize` 默认仍为 `min(2048, max(64, totalClusters))`；`citadel_1024` 默认视角选中簇 18,380 / 页 1,141，ring=2048 截断导致原子写顺序抖动、需求集合帧间漂移；Phase B 已支持 `?ringSize=32768`（浏览器实测使用）与运行时 `feedbackRingSize` 选项；基于 `feedbackCount` 的截断检测与自动扩容/CPU 需求并集留 Phase C。
- **32 MB 等低预算压力场景的 churn 抑制/准入控制**：`citadel_1024` 默认视角需求 ~1,141 页（槽 72,104 B）超过 32 MB（465 槽）容量 → 如实不收敛（16,643 淘汰 / 13,500 deferred）；Phase C 建议准入控制/需求分桶/优先级（VM `canAccommodate`/cooldown 思路）。
- 共享池 GPU 侧实际显存节省的浏览器 e2e 验证（当前共享池显存节省为 Node/真实页尺寸确定性量化；浏览器只验证逻辑/协议/每 runtime 页池）。
- 世界贴图并行 Range（当前 `loadAllTextures` 顺序 4 次；可并发/合并 planner）、HTTP/2 多路复用合并 Range、Worker 内 fetch、跨平台/浏览器矩阵与性能阈值回归基线（#1063/#1065 Phase C）。
- 画质/Hi-Z/Visibility Buffer（#1061）；编辑器面板（#1062）；npm 发布/Pages 站点正式验收（#1064）。

## 2. 流式数据流与模块边界

```text
HTTP static Range server (206)                     [range-server.mjs / Vite dev+preview middleware]
   │  Range bytes=0-255 → Header
   │  Range bytes=256-indexEnd-1 → 连续引导前缀 (codebook+metadata+PageDir+SliceDir+PhysOrder+RootData)
   ▼
parseVgcStreaming(prefix, fileBytes)  → VgcParsed (与整包解析同构；索引段 CRC 全验；slice 头/载荷 CRC 延后按需校验)
   │  rootDataBytes → decodeVgcRootPage（常驻根页，pinned）
   │  buildPageDag(vgc) → 页级父子 DAG
   ▼
每帧渲染（VirtualMeshCull beforeMain）:
   reset(counters + feedbackRing/feedbackCount 清零) → cull → finalize → feedback
   feedback compute: selectedClusters[4 桶] → clusterPage[clusterId] → pageId+1 → feedbackRing[slot]
   ▼（异步回读：webgpu.readBuffer；不阻塞 rAF）
StreamingController:
   decodeFeedbackRing(ring) → pool.applyFeedback(touches, frame)  （命中刷新 LRU / 缺页 miss）
   → pool.planAndEvict(demand, frame, inflightPages) （缺页请求 + 按预算 LRU 淘汰，保护 pinned/在途）
   → 缺页优先命中 decodedPageCache 直接安装；否则按 sliceIndex 分组
   → VgcSliceSource.fetchSliceBytes（slice 级 LRU 缓存 + 同 slice 在途合并 + Range 206）
   → WorkerDecodePool.decodeSlice（Web Worker 复用 decodeVgcSliceRange，Transferable 回传）
   → pool.installPage → onUpload:
        · GPU page payload arena（16 KiB 槽 stride，留存解码页载荷）
        · 单页解包（page-unpack）→ 写 render arena（vertexPos/vertexNormal/indices）
        · 更新该页簇 geom.vertBase/indexBaseWord 指向 arena 槽并 writeBuffer
   → 驻留/淘汰变化递增响应式 tick → 下一次 rAF 重新提交（静止收敛后 tick 不变 → 仍跳过提交）
```

**渲染零着色器改动复用 M1**：簇 80 B 结构体始终常驻 GPU（cull 选层/桶/统计与整包加载完全一致），仅 `geom.vertBase/indexBaseWord` 指向 arena 槽；未驻留/被淘汰页的簇指向保留的全零哑页（槽 0）→ 三角形退化不可见但 cull 仍会选中并在 feedback ring 中上报该页，从而形成「缺页 → 请求」的闭环。页驻留时解包写入该页 arena 槽并更新 geom 指向。`VirtualMeshStreamingSetup.ts` 负责装配 arena/页池/feedback 着色器入口/控制器，`VirtualMeshRuntime.ts` 仅在流式模式追加 feedback compute pass 与响应式 tick 触发重提交。

**完整性/版本校验**：VGC1 引导阶段校验 Header CRC、版本/标志/总长度、全部索引段 CRC（码本/元数据/PageDir/SliceDir/PhysOrder/RootData）、目录/记录布局不变量；每个 slice 解码时校验 `VSL1` 头、slice 整体 CRC、载荷 CRC 与逐页记录 CRC。统计 `integrity.{pagesDecoded,pagesCrcVerified,slicesCrcVerified}` 在 HUD 与验收中展示；损坏/截断直接抛带 `VGC1`/`VGS1` 前缀错误，不写入页缓存/页池。

## 3. HTTP Range 服务端要求与本地支持

**服务端要求（生产静态托管/CDN 需逐项验证）**

1. `GET`/`HEAD` 支持单段 `Range: bytes=start-end`，返回 `206 Partial Content`、`Content-Range: bytes start-end/total`、`Content-Length`、`Accept-Ranges: bytes`；`total` 必须等于资产真实长度（客户端校验）。
2. 越界/非法 Range 返回 `416 Range Not Satisfiable`（建议带 `Content-Range: bytes */total`）；网络错误/408/429/5xx 客户端指数退避重试（默认最多 2 次）。
3. 客户端不依赖 `Accept-Ranges` 探测：首个请求失败/返回 `200`（服务端忽略 Range）即按整包回退（客户端解析 `Content-Range` 与请求区间/总长度一致性，不能把错位 206 当成功）。
4. 可选支持确定性查询参数 `?r=start-end`（契约 §4.2；本批 dev 中间件与独立 server 同时支持且客户端 `rangeMode: 'header' | 'query'` 可切换），用于无法透传 Range 头但可透传 query 的托管/CDN。
5. 资产需 64 B 对齐（VGC1 slice 起始已对齐）与不可变 URL/版本化（HTTP 缓存 + `ETag`/`Last-Modified` 由服务端提供，客户端按 sliceIndex/内容 sha256 做缓存键）。
6. 本地开发/预览支持：
   - **Vite dev/preview 中间件**（`packages/feng3d/examples/vite.config.ts` 的 `virtualMeshStreamingPlugin`）：`/virtual-mesh/*` 转发 `createStaticRangeHandler`，支持 Range 头与 `?r=`、HEAD、416；dev 下按需把 `resources/virtual-mesh/<name>.vgm` 编码为 `<name>.vgc`（进程内缓存，`citadel_128` 约 0.2 s）；`build` 时把 ≤8 MiB 的 `.vgm` 编码为 `virtual-mesh/<name>.vgc` 产物（`citadel_128.vgc` 随构建产物进入预览/Pages；大资产不编码、不入库）。
   - **独立 Range 服务器**：`node tools/vgm-offline/range-server.mjs --root packages/feng3d/examples/resources --port 8087 [--range=off] [--log tmp/range.log]`；`--range=off` 模拟不支持 Range 的静态服务器（恒 200 整包），用于验证整包降级；`--log` 输出 JSONL 请求日志。
   - 说明：GitHub Pages / Vite preview 的 206 支持需在合并后对真实预览 URL 用 `curl -r 0-255 -D -` 核对；本批未部署公网预览（见 §8 风险与后续）。
   - 示例页默认资产使用**相对路径** `../../virtual-mesh/citadel_128.vgc`（dev 下解析为 `/virtual-mesh/citadel_128.vgc`；PR 预览/Pages 子路径下解析为 `<base>/virtual-mesh/citadel_128.vgc`，避免绝对根路径在子路径部署必然 404）；`?asset=` 同样支持相对/同源路径（如 `?asset=../../virtual-mesh/citadel_128.vgm`）。
7. **Phase B VWP1 世界包 Range**：`/virtual-mesh/world/world_demo.vwp1` 与普通 `.vgc` 一样由 Vite dev/preview 中间件/独立 Range 服务器提供单段 206（本批实测主站 GitHub Pages 对 `.vwp1` 与 `.vgc` 的 `Range: bytes=0-255` 均返回 `206` + `Content-Range: bytes 0-255/92480`（VWP1）/`/1254817`（VGC，v1.1 VMR3））。世界内所有 Range 请求都是同一 `.vwp1` URL 的**世界绝对字节偏移**：世界前缀 `[0, prefixEnd)`（2 次：Header 256 B + Manifest/4 表）、资产引导 `[asset.offset, asset.offset+bootstrapBytes)`（2 次：Header 256 B + 其余前缀，含 RootData）、slice `[asset.offset+slice.byteOffset, +slice.byteLength)`、贴图 `[texture.offset, +texture.length)`；`Vwp1StreamingWorld.rangePlan()` 给出完整映射，`rangeLog()` 记录每次 Range 状态/Content-Range/字节/耗时。

## 4. Worker 解码池

- **复用同一解码实现**：Worker 内调用运行时 `decodeVgcSliceRange` / `decodeVgcRootPage`（VGS1/rANS + VMZ8），不复制解码器逻辑；单测断言 Worker/主线程解码与整包解码逐字节一致（`small_16` 与 `citadel_128` 各 slice/root）。
- **初始化**：每个 Worker 一次 `init`（Header/PageDir/SliceDir/PhysOrder/码本等可克隆元数据），之后每次仅传 slice 索引 + 单 slice 字节（约 20 KB，Transferable），响应页载荷以 Transferable ArrayBuffer 零拷贝回传；Worker 内测量 `decodeMs` 与主线程往返耗时分别统计。
- **池/队列**：Worker 数可配置（默认 `min(4, max(2, hardwareConcurrency-1))`；`0` = 主线程降级）；任务 FIFO 队列分发给空闲 Worker；同 slice 在途请求在 `VgcSliceSource` 合并。
- **取消**：排队任务取消直接移出队列并拒绝 `AbortError`；在途任务取消终止对应 Worker 并重建替换（真取消），主线程不阻塞。
- **错误传播/降级**：Worker `error` 消息/`onerror` → 拒绝对应任务、重建 Worker（失败则全池降级主线程，记录 `fallbackReason`）；`allowMainThreadDecodeFallback: false` 时初始化失败直接抛错；所有失败计数与最后错误在统计/HUD 可见。
- **无阻塞证据**：浏览器验收默认场景 `workerMode='worker'`、`workerJobs=27`、`workerDecodeMsTotal≈235 ms`、`mainThreadDecodeMs=0`（主线程仅单页解包/上传 `≈23 ms`）；自动旋转 150 帧 rAF 间隔 p50 `17.5 ms` / p95 `18.1 ms`（1280×720 headless Chrome 159 / NVIDIA RTX 3070 级适配器）。

## 5. GPU 页池、淘汰、反馈与 DAG 驻留

### 5.1 槽位与 Arena

- 单槽预算 `slotBytes = maxPageBytes(16384) + maxVertsPerPage × 20 + maxIndexWordsPerPage × 4`（按资产元数据精确取最大值；`citadel_128` = **64,528 B**）；容量 `capacitySlots = floor(memoryBudgetMB × 1 MiB / slotBytes)`；预算必须 ≥ 常驻根页数，否则构造即抛明确错误（不静默降级）。
- GPU 侧实际分配：保留槽 0 作为全零哑页；`payloadArena: (1+capacitySlots) × 16384 B`（页解码载荷 16 KiB stride，按契约留存）+ render arenas `(1+capacitySlots) × (maxVerts × 20 B + maxIndexWords × 4 B)` + 常驻簇元数据 `80 B × totalClusters`。
- 内存分项在 `getStreamingStats().memory` 与 `getMemoryStats().streaming` 中给出（`budgetBytes/slotBytes/capacitySlots/payloadArenaBytes/renderArenaBytes/clusterMetadataBytes/feedbackRingBytes`）。`citadel_128` 8 MB 预算：129 槽；payload arena 2.13 MB + render arena 6.26 MB + 簇元数据 0.30 MB + feedback ring 8 KB。
- **已知设计取舍（Phase B 优化）**：本批 render arena 按 `capacitySlots × 最坏页解包尺寸` 预分配、且同时保留 payload arena（比真实 GPU 页池理论下界大）；VM 采用 4 KB 块跨资产共享 arena 与按页 stride 上传，后续 Phase B 可按实际解码载荷/页布局压缩 render arena，避免「预算占用本身随槽数放大」。

### 5.2 驻留/淘汰策略

- 根页（`pageId 0..rootPageCount-1`）加载后 pinned，不参与淘汰。
- 缺页安装时若无空槽，按确定性 LRU 选牺牲页：`lastTouchFrame` 最小 → `installSeq` 最小 → `pageId` 最大；跳过 pinned 与受保护页（当前在途/需求页）；`planAndEvict` 先按需求与容量主动淘汰（reason=`budget`），`installPage` 紧急淘汰 reason=`lru`。
- 淘汰回调把该页簇 geom 指回哑页并 `writeBuffer` 更新簇区间；不释放/重建 GPUBuffer（避免绑定失效），槽位立即复用。
- 预算不足且需求超过容量：`planAndEvict` 只发起可容纳数量的请求并计 `deferred`，安装失败计 `rejected`，`converged` 保持 false（不虚报收敛）；2 MB 预算实测（容量 32 槽，默认视角需求 80 页）：驻留 ≤32、淘汰 481、延迟请求 303、未解决 49、`converged=false`、0 error。

### 5.3 GPU feedback ring

- `shaders/tsl/feedback.ts`（TSL 单源）：`clear` 着色器（reset 阶段额外 ComputeObject）清零 ring 与 `feedbackCount`；`feedback` 着色器（finalize 后）按 4 桶选中簇读取 `clusterPage[clusterId]`，原子取槽写入 `pageId + 1`（0 为空槽），超过 `ringSize` 丢弃；`ringSize` 默认 `min(2048, max(64, totalClusters))`。
- 异步回读：`webgpu.readBuffer(feedbackRingU32)`（copy 命令排在当前渲染 submit 之后，`pump` 推迟到微任务确保读到当前帧 ring）；解码去重得到 touched 页；ring 为空/回读失败时回退 CPU 参考选层（`cullReference` + `planResidencyForSelection`）需求（`feedback=cpu` 可强制该路径验证）。
- 反馈驱动闭环：`applyFeedback` 刷新命中页 LRU，未驻留页 miss → 计划请求；验收断言默认场景 `lastDemandSource='gpu-feedback'`、`gpuFeedbackFrames=3`、`cpuFallbackDemandFrames=0`；`feedback=cpu` 场景 `lastDemandSource='cpu-fallback'` 且收敛。
- 回读耗时：3~4 次回读合计 `≈149 ms`（每次约 40–50 ms，headless Chrome queue 同步/映射开销）；后续可降频/双缓冲/持久 mapping 优化（Phase B）。

### 5.4 页级 DAG 驻留

- `buildPageDag(vgc)`：组父子关系来自簇 `groupId → childGroupId`；页父子关系来自父簇 `pageId → childGroupId 所在页/childPageId`（与离线不变量「组依赖 = 引用该组的父簇所在组集合」一致）；根页无父页。
- 默认策略（最小必要页）：消费选层结果（`cullReference.selected` 或 GPU feedback 选中页），**只请求被选中簇所在页**（去重、按 `(LOD 降序, pageId 升序)` 排序），不加载未选中的兄弟/子页；`includeAncestors=true` 可选并入父页闭包（粗 LOD 优先；成环安全），`maxPages` 截断时保留粗 LOD 页并报告 `truncated`。
- 浏览器实测：默认视角需求 80 页 / 8 MB 预算驻留 81（含根页）；6 MB 预算（97 槽）下 near 需求 50 页、far 需求 75 页，视角切换期间累计 `budget` 淘汰 28 页、回默认视角时解码缓存直装 40 页（`cacheFastInstalls=40`、`decodeCacheHits=40`、无新增 Range）；CPU 参考校验 1153 选中簇与 GPU 逐簇一致且父子冲突 0。
- 未做 ghost-ancestor bypass（Phase A）；Phase B 见 §5.6。

### 5.5 跨资产共享 4 KB 块 arena/页池（Phase B 最小闭环）

- **`SharedPageArena`（`GPU/shared-page-arena.ts`）**：统一预算按 4096 B 块切分；`allocate(byteLength)` 取 `ceil(byteLength/4096)` 个**连续块**（best-fit：最小可容纳空闲段，同尺寸取起始块最小）；`free(blockStart, blockCount)` 校验归属/长度并向后/向前合并相邻空闲段（coalesce）；统计 `usedBlocks/freeBlocks/usedBytes/allocations/frees/failedAllocations/coalesces/peakUsedBlocks/largestFreeRunBlocks/fragmentation`。确定性、无 GPU 依赖。
- **`SharedPagePool`（`GPU/shared-page-pool.ts`）**：页键 `assetId#pageId`；页大小 = 解码载荷 + 实际解包渲染数据（`ceil` 到 4 KB 块），统一预算跨资产/跨实例共享；自动淘汰按确定性 LRU（`lastTouchFrame` → `installSeq` → 页键）并跳过 pinned/被引用（`refCount>0`）/受保护页；`acquire(assetId,pageId,ownerId)`/`acquirePages`/`releaseOwner(ownerId)` 维护多实例引用计数并返回引用归零页键，`sharedPageHits` 记录共享命中；`applyFeedback`/`planAndEvict`/`installPage`/`evictPage`/`evictLRU`/`reset` 与 `perAsset` 统计（驻留/峰值/安装/淘汰/命中/载荷/渲染/引用页）。
- **量化（citadel_128 真实页尺寸，8 MB 预算；详见 §8）**：200 页实际总字节 10.61 MB vs 固定槽位口径 12.91 MB（0.8225×）；固定槽位容量 129 页 vs 共享 4 KB 池在 8 MB 内可装 **153 页**（+18.6%；贪心上界 158 页），同页数省 **15.24%**；需求=全部 200 页循环 5 轮（预算不足 LRU 压测）稳态命中率 **76.5%** vs 固定容量命中 129/200=64.5%。
- **诚实边界**：共享池为**逻辑**分配/回收/引用计数/统计 + 上传/淘汰回调注入；本批 GPU 装配仍每 runtime 独立 arena（`VirtualMeshStreamingSetup` 预分配 `payloadArena + renderArena`）；统一 GPU 4 KB 缓冲区的跨 runtime 块偏移装配留 Phase C（见 §10）。

### 5.6 ghost-ancestor bypass（Phase B）

- `computeGhostAncestorBypass(dag, selectedPages, { isResident, ghostPages })`：沿页级 DAG 向上收集缺失/ghost 祖先页（根页恒常驻不计），返回 `ghostAncestors/bypassedPages/bypassedEdges/maxGhostDepth`；选中页全部保留、不从计划移除（非阻塞），祖先缺失不强制下载；成环安全（visited 去重）。
- `planResidencyWithGhostBypass`：在 `planResidencyForSelection` 上叠加旁路统计；`includeAncestors=false`（默认）只请求选中页并报告缺失祖先；`includeAncestors=true` 时祖先进入计划，已被请求的祖先不再算 ghost；`blockedPages` 恒为空（断言非阻塞）。
- `createGhostAncestorTracker(dag)`：`updateResident(residentPages)` 重算当前 ghost 集合（祖先回归清除 ghost 并计 `clearedGhosts`）；`onPageEvicted(pageId)` 若仍有驻留后代则把祖先标 ghost（后代保持驻留/不被错误淘汰），叶子页淘汰不标 ghost；统计 `bypassActivations/ghostedPages/clearedGhosts/evictedAncestors/affectedDescendantEvents`。
- 控制器：`VirtualMeshStreamingControllerOptions.ghostAncestorBypass=true` 时按需/安装后刷新 ghost 跟踪并累计 `ghostBypassFrames/ghostAncestorsSkipped/ghostBypassedPages/ghostBypassedEdges/ghostBypassActivations/ghostMaxDepth`；`VirtualMeshStreamingOptions.ghostAncestorBypass` 透传（`StreamingDemo ?ghost=0` 可关，默认开启仅统计不改选层需求）。
- 量化（citadel_128 叶子页选择：93 叶子页 / 1,660 选中簇）：ghost bypass 计划 93 页 vs 保守祖先闭包 199 页（**跳过 106 个祖先页**），跳过祖先 4 KB 块字节 **5,754,880 B（占闭包 52.25%）**，旁路边 3,395、最大深度 7、`blockedPages=0`；浏览器小世界 `small_16` 实测 `ghostAncestorsSkipped=3`，`citadel_1024` 96 MB 收敛场景 `ghostAncestorsSkipped=23,008 / ghostBypassedEdges=3,689,002 / ghostMaxDepth=12`（见 §8）。

### 5.7 feedback 回读降频（Phase B）

- `createFeedbackThrottle(options)`（`streaming/feedback-throttle.ts`）：
  - `mode:'fixed'`：固定 `minIntervalFrames`；
  - `mode:'adaptive'`：每次回读后按耗时与是否空读调整间隔：`readMs > targetReadMs` 或（`idleBackoff` 且空读）→ 增大（`×growFactor`，上限 `maxIntervalFrames`）；`readMs <= targetReadMs*0.5` → 减小（下限 `minIntervalFrames`）；`notifyActivity()` 立即复位到最小间隔；统计 `reads/skipped/skippedIdle/skippedThrottled/readMsTotal/lastReadMs/avgReadMs/maxReadMs/emptyReads/nonEmptyReads/adaptiveIncreases/adaptiveDecreases/activityResets`。
- 控制器：`feedbackThrottle` 选项启用后替换固定 `feedbackIntervalFrames` 的到期判断；未到期帧直接跳过回读并累计 `feedbackSkippedReads/feedbackIdleSkips/feedbackThrottledSkips`；`stats()` 暴露 `feedbackThrottleMode/feedbackEffectiveIntervalFrames/feedbackLastReadMs/feedbackAvgReadMs/feedbackAdaptiveIncreases/feedbackAdaptiveDecreases`；`waitForConverged` 强制回读不受降频影响。
- **量化模拟**（§8 / bench JSON：150 帧，活跃需求 1–20、收敛空读 21–59、新需求 60–150 持续，每次回读 40 ms）：`fixed-2` 75 次 / 3,000 ms / 新需求发现延迟 1 帧（16.7 ms）；`fixed-4` 37 次 / 1,480 ms / 延迟 3 帧（50 ms）；`adaptive(1..16, target 12 ms)` 12 次 / 480 ms（回读开销 **−84%**）/ 延迟 3 帧（50 ms，决定于增大后的间隔相位）；`adaptive + notifyActivity` 14 次 / 560 ms（**−81.33%**）/ 延迟 0 帧。结论：高回读耗时/静止场景显著省回读；自适应在不主动通知活动时新需求发现延迟最多可接近 `maxIntervalFrames`（此模拟中 3 帧）；Phase C 建议在相机/阈值变化时调用 `notifyActivity`（throttle 模块 API 已提供，控制器尚未自动挂接相机变化事件）。浏览器 `citadel_1024` 96 MB 收敛场景实测 `feedbackReads=29 / feedbackSkippedReads=62 / effectiveInterval=8 / adaptiveIncreases=2`（总回读耗时含在 HUD/统计）。

### 5.8 多资产/多实例页级 DAG 驻留（Phase B）

- `createMultiAssetDagResidency()`（`streaming/multi-asset-residency.ts`）：`registerAsset(assetId, vgc)` 构建/缓存页级 DAG；`setInstanceSelection(instanceId, assetId, selectedClusters, { includeAncestors?, maxPages? })` 为每个实例维护选层计划；`plan({ ghostAncestorBypass, isResident, ghostPagesByAsset })` 合并为页键 `assetId#pageId` 去重的**多根**请求计划：
  - `pages` 含根页/非根页，带 `refCount`（被多少实例引用）、`root`、`ghostBypass`、`lodLevel`；
  - 所有已注册资产根页均为多根常驻（即使暂无实例）；`requests` 仅非根页；`roots` 所有根页；
  - `stats`：`uniquePages/totalRefs/sharedPages/extraRefsSaved/rootPages/perAsset{instances,uniquePages,totalRefs,sharedPages,rootPages,ghostAncestors}`；
  - `removeInstance(instanceId)` 返回不再被任何实例/根常驻引用的页键（可释放），根页不随实例释放。
- 量化（`world_demo.vwp1` 3 资产 × 2 实例 = 6 实例，全部页选中）：`uniquePages=6`、`totalRefs=12`、`sharedPages=6`、`duplicateRefsSaved=6`、`roots=3`（即 2 实例共享同一资产页只请求/驻留一次）；ghost 旁路统计 `ghostAncestors=3`。

## 5B. VWP1 多资产 / 世界包并发 Range 流式（Phase B）

```text
openVwp1StreamingWorld({ url, rangeMode?, workerCount?, maxConcurrentSlices?, isolateAssetErrors?, assetIds? })
  → Range 0-255 → parseVwp1Header → tablesEnd
  → Range 256..tablesEnd-1 → parseVwp1Prefix(prefix, fileBytes)   [2 次世界前缀 Range]
  → 并发打开目标资产（每资产）：
      Range asset.offset..+255 → getVwp1AssetBootstrapRange(header 256)
      Range asset.offset+256..+bootstrapBytes-1 → parseVgcStreaming(bootstrap, entry.length)
      rootDataBytes = bootstrap[header.rootDataOffset .. +rootDataBytes]
      slice 绝对区间 = asset.offset + vgc.sliceEntries[s].byteOffset
      createVgcSliceSource(resolveSliceRange, expectedTotal=世界 fileBytes)
      createVgcStreamingAssetFromVgc(...)（Worker 解码池 + 解码页缓存 + 页级 DAG，与单文件 VGC1 共用）
  → 可选纹理 Range：loadTexture(id) / loadAllTextures() → decodeVtc1
  → fetchDecodePages([{ assetId, pageIds }...])
      → 按 (assetId, sliceIndex/root) 拆任务；世界级 maxConcurrentSlices 限流；
        单资产/单任务失败或 Abort 隔离记录（items/failedAssets/cancelledAssets/failedTasks/cancelledTasks）
  → cancelAsset(assetId)/cancelAll() → AbortSignal 取消在途 Range + Worker 解码
  → rangePlan()/rangeLog()/stats() 提供世界绝对偏移映射与请求审计
```

- **API 导出（`@feng3d/virtual-mesh`）**：`openVwp1StreamingWorld`、类型 `OpenVwp1StreamingOptions`/`OpenVwp1StreamingWorldResult`/`Vwp1StreamingWorld`/`Vwp1WorldStreamingAsset`/`Vwp1RangePlan`/`Vwp1WorldStreamingStats`/`Vwp1WorldDecodeRequest`/`Vwp1WorldDecodeResult`；`parseVwp1Header`；`VgcStreamingAsset` 装配复用 `createVgcStreamingAssetFromVgc`；共享池/arena/ghost/降频/多资产 DAG 导出见 §5.5–§5.8。
- **回退与隔离**：世界探测返回 200 整包 → `{ kind:'fallback', reason:'range-unsupported', fullBody }`（调用方走 `loadVirtualWorldAsset` 整包静态）；非 VWP1 → `not-vwp1`；世界缺失/损坏抛错（示例页回退 `loadVirtualWorldWithFallback` 单资产）；`isolateAssetErrors=true`（默认）时单个内嵌资产打开/取页失败仅记录 `assetErrors`/`failedAssets`，其他资产继续；`isolateAssetErrors=false` 时首个打开失败抛错。`VirtualMeshWorldDemo ?streaming=1` 遇到单资产打开失败会跳过该实例继续渲染其余资产（浏览器实测 3→2 实例、0 app error）。
- **示例页**：`VirtualMeshWorldDemo.html?streaming=1&budget=8&workers=&feedbackInterval=&feedbackThrottle=adaptive`；`VirtualMeshRuntime` 新增 `streamingAsset` 预打开资产钩子与 `VirtualMeshStreamingOptions.instanceTransform`（流式模式下对簇球/误差与每页解包顶点应用平移+均匀缩放，不改共享资产元数据；多实例同资产时每个实例独立打开一份流式资产副本避免 dispose 互扰）。
- **服务端/Pages**：世界绝对偏移 Range 与 `.vgc` 同要求（单段 206 + Content-Range + Accept-Ranges）；主站 Pages 已实测 `.vwp1`/`.vgc` 均 206（§8）。

## 6. 回退路径与错误处理

| 条件 | 行为 | 证据 |
|---|---|---|
| `streaming` 未开启（默认） | 既有整包静态加载，行为/API 不变 | 既有 69 条测试保持通过 |
| VGC1 + Range 206 | 流式闭环（上述） | 默认/视角切换/query 场景 PASS |
| 非 VGC1 资产（如 `.vgm`）且 `streaming=1` | 探测头完成后回退整包静态加载（`fallback.reason` 含 `asset-not-vgc`，`active=false`、`assetKind='static-vgm'`、静态加载耗时记录） | 浏览器 `fallback-vgm` 场景 PASS；单测 `openVgcStreamingAsset` fallback |
| 服务端返回 200 整包（忽略 Range） | 引导探测保留整包字节 → 回退静态整包加载（不二次请求；`range-unsupported`） | 单测真实 range-server `--range=off` + 集成测试 PASS |
| 流式 Range/解码错误且允许回退（默认） | 捕获错误 → 丢弃流式上下文 → 整包静态加载；`fallbackToStatic: false` 时抛出；运行时循环内失败计入 `slicesFailed/lastError` 不崩溃 | 单测/集成 503 重试、永久失败、404 等 |
| 流式/静态资产加载失败 | 示例页回退既有网格渲染路径（CubeGeometry + ForwardRenderer）并显示 banner，0 console error | 浏览器 `missing-asset` 场景 PASS |
| 无 WebGPU / 无 `bgra8unorm-storage` | 明确提示 + 不白屏崩溃 | 浏览器 `no-webgpu=1` 场景 PASS |
| Range 请求瞬时失败 | 408/429/5xx/网络错误/超时指数退避重试（默认 2 次），404/416/Content-Range 不一致不重试 | 单测 + 集成 503 重试 PASS |

**静态回退仍可用的功能**：`loadVirtualMeshAsset` 对 `.vgc`/`.vgm` 自动嗅探、`assetSha256`、全量解码/解包、静态网格基线（`baseline`）与 `?streaming=0` 对照路径均保留；流式模式下基线网格不构建（`baselineVertexCount=0`，`mode='static'` 在流式示例中不提供静态基线切换；需要静态基线对照时使用 `?streaming=0`）。

**浏览器缓存部分响应保护（在线预览实测）**：流式探测对非 VGC1 资产（如 `.vgm`）会先发 `Range: bytes=0-255`（返回 206）；部分静态托管/CDN（实测 GitHub Pages，`Cache-Control: max-age=600`）的浏览器缓存会把该 206 部分响应误用于后续无 Range 整包 `fetch`（HTTP 200 但 body 仅 256 B），导致静态回退解析失败。`loadVirtualMeshAsset` 的默认整包 fetch 现强制 `{ cache: 'no-store' }` 绕开该缓存问题（单测断言；流式主路径不受影响）；`?r=start-end` 查询模式在 GitHub Pages 上不生效（返回 200 整包）时按设计自动回退 `static-vgc` 整包加载。

## 7. 测试与命令

```bash
# 1) 单元/集成测试（33 个常规测试文件 / 215 条通过 + 3 个默认 skip 基准 spec；含 #1059 Phase A 8 文件 36 条 + Phase B streamingPhaseB.spec.ts 12 条 + Phase B bench spec 默认 skip；合并 #1090 后新增 phaseBComponent.spec.ts 3 条）
npx vitest run packages/virtual-mesh          # 或 npm run test:virtual-mesh

# 2) 全量单测 + 覆盖率门禁 + 覆盖率虚高自检 + 按包地板
npm run test:coverage

# 3) 可重复 demo / 验收脚本（自动启动 Vite dev server + headless Chrome；需先 npm ci 且本机有 Chrome）
#    Phase A 回归（28 项）
node scripts/virtual-mesh-streaming-demo.mjs --out tmp/vm-streaming-evidence \
     --report-json docs/benchmarks/1059-streaming-bench.json
#    Phase B 多资产 VWP1 流式/错误隔离/回退 + 可选 10M+ 大资产（大资产临时复制、测后删除、不入库）
node scripts/verify-virtual-mesh-streaming-phaseb.mjs --out tmp/vm-streaming-phaseb \
     --report-json docs/benchmarks/1059b-streaming-phaseb-browser.json \
     --large-asset <citadel_1024.vgc 路径>       # 省略 --large-asset 则跳过 10M+ 场景并如实标注
#    Phase B Node 基准（共享 4 KB 池/ghost bypass/feedback 降频/多资产 DAG）+ 合并浏览器报告输出 JSON/CSV
node scripts/bench-virtual-mesh-streaming-phaseb.mjs \
     --out docs/benchmarks/1059b-streaming-phaseb.json \
     --csv docs/benchmarks/1059b-streaming-phaseb.csv \
     --browser-report docs/benchmarks/1059b-streaming-phaseb-browser.json
#    世界示例静态回归（#1060B 20 项）与 Phase A 流式/World 示例回归
node scripts/verify-virtual-mesh-world-demo.mjs --out tmp/vm-world-evidence

# 4) 独立 Range 服务器（手动调试示例页/curl 验证 206）
node tools/vgm-offline/range-server.mjs --root packages/feng3d/examples/resources --port 8087
#   curl -r 0-255 -D - http://127.0.0.1:8087/virtual-mesh/citadel_128.vgc   （需要先有 .vgc 或由 Vite dev 生成）
#   curl -r 0-255 -D - http://127.0.0.1:8087/virtual-mesh/world/world_demo.vwp1

# 5) 类型检查 / lint / 文档与许可门禁
node ./node_modules/typescript/bin/tsc -p packages/virtual-mesh/tsconfig.json --noEmit
node ./node_modules/typescript/bin/tsc -p packages/feng3d/examples/tsconfig.json --noEmit
npm run lint:ci && npm run lint:examples
node scripts/check-docs-links.mjs && node scripts/check-doc-refs-in-code.mjs && node scripts/check-license-compliance.mjs
```

**#1059 新增测试清单（8 文件 / 36 条，详见 [virtual-mesh-tests.md](./virtual-mesh-tests.md)）**

| 文件 | 条数 | 覆盖 |
|---|---:|---|
| `streamingRange.spec.ts` | 7 | Content-Range/Range 头/query 解析与边界；HttpRangeSource 206 校验/200 回退/416/404/重试/取消/超时/query；`parseVgcStreaming` 与整包 `parseVgc` 等价及截断/CRC 错误；真实 Range server 206/Content-Range/首尾 slice/HEAD/`?r=`/416/日志/路径穿越；`produce` 虚拟文件中间件；引导探测 fallback（非 VGC/200 整包/404）；pagesPerSlice=1/3/4 边界 |
| `streamingSliceSource.spec.ts` | 2 | slice 缓存命中/在途合并/`?r=` URL/清缓存/禁用/上限；200 整包切 slice `fullFallbacks`；404 失败计数 |
| `streamingWorkerPool.spec.ts` | 6 | Worker 池并发解码 bit-exact（slice/root，small_16 + citadel_128）；排队/预取消/在途取消终止重建；error 消息/onerror 崩溃恢复；主线程降级（workerCount=0/createWorker 抛错/禁止降级）；未初始化/释放/消息协议直测 |
| `streamingPagePool.spec.ts` | 6 | 预算/槽位/参数与根页预算不足错误；安装/上传/复用/淘汰/复位；feedback 命中/缺页/LRU 确定性/保护 pinned；planAndEvict/延迟/紧急淘汰/budget-exhausted；feedback ring 编解码/截断/mock 异步回读/丢帧/页池闭环；解码页 LRU 缓存 |
| `streamingDag.spec.ts` | 4 | 页/组父子图对称/排序/无自环/根页常驻；父页闭包/成环安全/优先级；`pageIdsOfSelection` / `planResidencyForSelection` 最小必要页/保守闭包/maxPages 截断/`selectMissingPages`；citadel_128 远近视角页数与 LOD 粗化 |
| `streamingUnpack.spec.ts` | 2 | `small_16` + `citadel_128` 逐页解包拼装与 `buildGeometryBuffers` 逐字节一致（顶点/法线/索引/簇局部基址）；短/零/损坏载荷与非法页号健壮性 |
| `streamingShaders.spec.ts` | 4 | feedback clear/feedback WGSL 生成、storage ≤8、反射/管线布局、4 桶 unroll/原子写/ringSize 参数化/clamp/确定性 |
| `streamingController.spec.ts` | 5 | 真实 Range server + Worker 池 + 页池 + mock feedback ring + 缓存端到端闭环（载荷 bit-exact）；视角需求切换 LRU 淘汰 + 解码缓存直装 + Range 计数受控；预算不足 deferred/拒绝/未收敛不崩溃；503 重试/query 模式/CPU 降级/永久失败记录/取消/fallback/404；根页与主线程降级路径 |
| `streamingEdge.spec.ts`（#1065 Phase B 新增） | 18 | 控制器 CPU 兜底/反馈失败与空读/间隔节流/并发合并在途/取消与失败/缓存直装/init 幂等与失败/收敛超时；页缓存 LRU 与统计；页池 reset/非法参数/tie-break；切片源 LRU 淘汰/超大不缓存/整包回退长度校验/失败清理；Range 预取消/超时/重试回调/backoff/网络重试/probe 200 回退/引导第二阶段 200 降级；Worker 可控端口 postMessage 抛错/初始化 onerror 降级与严格模式/迟到响应/重复 init/默认主线程；DAG 驻留边界；loader mock Range 进度/过滤去重/缓存命中/取消/fallback/404。并修复 `worker-decode-pool.ts` 降级切换主线程时 `initPending` 未清零导致多 Worker 异步初始化失败挂起的边界缺陷 |
| `streamingPhaseB.spec.ts`（#1059 Phase B 新增） | 12 | 共享 4 KB arena best-fit/合并/碎片/越界/失败统计；共享页池跨资产预算/4 KB 块按真实尺寸分配回收/LRU 淘汰/引用计数多实例共享/`planAndEvict` 保护/`budget-exhausted`/perAsset 统计/真实 citadel_128 页尺寸量化（8 MB：固定 129 槽 vs 共享 153 页、同页数省 15.24%、LRU 压测命中率 76.5%）；ghost-ancestor bypass 合成 DAG + citadel_128 子页/闭包/成环/非法输入、tracker 淘汰标 ghost/后代保持/祖先回归清除/统计；feedback throttle fixed/adaptive 增减/上下界/idleBackoff/notifyActivity/reset/参数 clamp；多资产多实例 DAG 多根/去重/共享引用/实例释放/ghost 旁路；VWP1 世界并发 Range 206+Content-Range/世界偏移映射/多资产并发取页 bit-exact/缓存/贴图 Range/query 模式；单资产 500 错误隔离（其余资产继续、不隔离抛错）/200 整包 fallback/非 VWP1/404；预取消 signal/在途 `cancelAsset`/dispose 幂等；StreamingController ghost 旁路统计 + adaptive 降频跳帧/effective interval |
| `streamingPhaseBBench.spec.ts`（#1059 Phase B 基准，默认 skip） | 1 | 环境变量 `VM_STREAMING_PHASEB_BENCH_OUT` 触发：共享 4 KB 池 vs 固定槽位量化、ghost bypass 祖先跳过字节、feedback 回读降频模拟（fixed/adaptive/notifyActivity 回读次数/耗时/需求发现延迟）、world_demo 3 资产×2 实例 DAG 驻留去重 |

**#1059 Phase C 新增测试**：`packages/virtual-mesh/test/streamingPhaseC.spec.ts`（9 条）+ `streamingPhaseCEdge.spec.ts`（12 条边界/分支覆盖）+ `streamingPhaseCBench.spec.ts`（默认 skip 基准）；`npx vitest run packages/virtual-mesh` 为 **35 passed files + 4 skipped 基准（39 文件）/ 272 passed + 4 skipped**（Phase C 21 条常规测试 + 1 个 skip 基准 spec；以 CI 实测为准）。

**覆盖率（本机 `vitest run --coverage` 实测，2026-12-17；Phase B 合并 master #1090 后）**：`virtual-mesh` 54 个受统计源文件 / 51 有覆盖（未覆盖仍为纯类型 `data/VirtualMeshStreaming.ts`、GPU 装配 `logic/VirtualMeshStreamingSetup.ts`、Worker 入口 `streaming/decode-worker.ts`——后两者由浏览器验收 40/40 + 线上预览 17/17 覆盖真实路径）；语句 **80.40** / 分支 **74.62** / 函数 **87.57** / 行 **83.03**（Phase A 为 75.13 / 67.05 / 82.11 / 78.88；新增 `shared-page-arena` 97.5% 行、`shared-page-pool` 88.4%、`world-streaming` 91.9%、`multi-asset-residency` 99.2%、`feedback-throttle` 100%、`dag-residency` 100%、`streaming-controller` 98.7%）；本包 **30 个常规测试文件通过 / 215 条通过 + 3 个默认 skip 基准 spec**（共 33 文件：30 passed + 3 skipped；合并 #1090 的 `phaseBComponent.spec.ts` 3 条）；全量（本机排除 Windows EBUSY 的无关 `gateExitCodesRoster.spec.ts`）**461 files（458 passed + 3 skipped）/ 5,022 passed + 4 skipped**（CI Linux 含该 spec 约 462 files / 5,047 passed + 4 skipped）；全局 **68.35 / 59.02 / 62.51 / 69.37**（语句/分支/函数/行；阈值 `52/42/45/52` 未变）。`scripts/coverage-floors-baseline.json` 保留 Phase B 上调的 `virtual-mesh` 地板（语句 80.34 / 分支 74.64 / 函数 87.38 / 行 82.96；合并后实测 80.40/74.62/87.57/83.03 均不低于门槛，分支余量 0.18 ≥ 容差 0.20 内；其它包地板未动，history 已记录）；`check-coverage-inflation` 通过；`coverage-by-package-floors` 通过。

> 说明：`logic/VirtualMeshStreamingSetup.ts`（含 Phase B `instanceTransform`/`ghostAncestorBypass`/`feedbackThrottle` 透传）与 `logic/VirtualMeshRuntime.ts` 的 GPU 装配/提交路径依赖真实 WebGPU device 与 feng3d `View`，Node 单测只覆盖可注入的纯逻辑部分；其真实路径由 `scripts/virtual-mesh-streaming-demo.mjs`（Phase A 28/28）、`scripts/verify-virtual-mesh-streaming-phaseb.mjs`（Phase B 40/40）与线上预览实测（17/17，见 PR #1091 §11）在 headless Chrome 中端到端验证（0 console/page/validation error）。#1065 Phase C 可继续补 mock device 或浏览器 e2e 覆盖该文件。

## 8. 验收结果与量化数据

**环境**：Windows 11 x64、Node v22.24.0、Chrome 159.0.8154.60（Playwright headless，`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist`）、适配器 `nvidia / ampere`（RTX 3070 级）、视口 1280×720 DPR=1、单次运行；资产 `citadel_128.vgc`（由入库 `citadel_128.vgm` 2,470,327 B 编码，1,265,377 B，sha256 `1841d6c9…`，200 页 / 1 根页 / 50 slice / 4 页每 slice / 3,520 簇 / 405 组 / 9 LOD / 196,608 源三角）。

**验收命令**：`node scripts/virtual-mesh-streaming-demo.mjs --out tmp/vm-streaming-evidence --report-json docs/benchmarks/1059-streaming-bench.json` → `RESULT: PASS (28/28)`。

**生产构建/预览复核（2026-12-17）**：`vite build` 产物 `packages/feng3d/examples/public/virtual-mesh/citadel_128.vgc`（1,265,377 B，与离线编码 sha256 一致）与 `assets/decode-worker-*.js`（34.6 kB Worker bundle）均可生成；`vite preview` 中间件对 `Range: bytes=0-255` 返回 `206` + `Content-Range: bytes 0-255/1265377`；`node scripts/virtual-mesh-streaming-demo.mjs --url http://127.0.0.1:3018 --out tmp/vm-streaming-evidence-preview` 同样 `RESULT: PASS (28/28)`（预览构建去除了 dev 模块转换开销：加载初始化 47.2 ms、引导 11.7 ms、收敛 384.4 ms；本文件主表保留默认 dev 模式脚本可重复口径，预览数据仅作生产链路复核证据）。

| 指标（默认视角，8 MB 预算） | 实测 |
|---|---:|
| 流式加载初始化（引导+Worker+根页） | 230 ms |
| 首帧 feedback 非空 / 首页驻留 / 收敛（自流式开始） | 443 / 468 / 550 ms |
| 收敛相对加载完成 | 320 ms |
| HTTP 请求（全部 206，0 次 200 整包） | 28（2 引导前缀 + 26 slice） |
| Range wire 字节 / 资产总字节 | 707,129 B（0.67 MB）/ 1,265,377 B（1.21 MB） |
| 引导前缀字节 | 96,828 B（Header 256 + 索引/元数据/RootData） |
| Worker 解码任务 / 解码页数（slice 内页缓存） | 27 / 104 页（请求 80 页 + 同 slice 邻页预缓存） |
| Worker 内解码耗时合计 / 平均 | 235.3 ms / 8.71 ms/任务（往返平均 9.87 ms） |
| 主线程同步解码阻塞 | **0 ms**（主线程单页解包上传合计 23.4 ms） |
| 页池预算 / 容量 / 收敛后驻留 | 8 MB / 129 槽 × 64,528 B / 81 槽（含 1 根页，已用 4.98 MB） |
| feedback 命中 / 未命中 / 命中率 | 160 / 80 / 66.7% |
| feedback ring 回读 | ring 2048 槽，3~4 次回读合计 149 ms（每次约 40–50 ms） |
| 默认视角淘汰 / 默认视角 deferred | 0 / 0（需求 80 页 < 128 非根槽） |
| 自动旋转 150 帧 rAF 间隔 p50 / p95 | 17.5 ms / 18.1 ms（约 57–60 fps） |
| 静态整包对照（`?streaming=0`）加载 / 同步解码 / 解包 | 180.6 ms / 125.5 ms / 25.0 ms |
| 流式收敛画面 vs 静态整包仅渲染画面（隐藏 HUD） | 强差异像素 0 / 921,600，平均绝对差 0（像素级一致） |

| 视角切换（6 MB 预算 / 97 槽） | 实测 |
|---|---:|
| near 需求 / 驻留 | 50 页 / 92 槽 |
| far 需求 / 驻留 | 75 页 / 97 槽 |
| near→far 淘汰（`budget`/LRU） | 28 页 |
| 回默认视角 解码缓存直装 / 命中 | 40 页 / 40 |

| 预算不足（2 MB / 32 槽，默认视角需求 80 页） | 实测 |
|---|---:|
| 驻留 / 容量 | 32 / 32（不超预算） |
| 累计淘汰 / 延迟请求 / 未解决 | 481 / 303 / 49 |
| 命中率 | 36.3% |
| converged | false（如实记录预算不足，不虚报） |
| console / page / validation error | 0 / 0 / 0 |

**验收场景清单（28/28 PASS）**：默认流式（收敛/Worker/Range 206/GPU feedback/页池预算/完整性/CPU 参考/0 error/稳态帧时/截图非空）×10；视角切换（初始/近/远收敛、LRU 淘汰、缓存重载、0 error）×6；2 MB 预算（不超预算/淘汰+延迟记录/0 error）×3；静态对照（加载分项/0 error/像素一致）×3；降级（非 VGC `.vgm` 回退/0 error、CPU 反馈兜底、query Range、无 WebGPU 提示、资产缺失网格回退）×6；合计 28 项全部通过。

**截图（headless Playwright，1280×720，输出在 `tmp/vm-streaming-evidence/`，不提交仓库）**

| 文件 | 非背景像素占比 | 平均亮度 | 用途 |
|---|---:|---:|---|
| `1059-streaming-default.png` | 21.3% | 26.46 | 流式默认视角 + HUD（Range/Worker/页池/feedback/帧时/GPU 统计） |
| `1059-streaming-render.png` | 12.9% | 18.07 | 隐藏 HUD 仅渲染画面，用于与静态对照像素比较 |
| `1059-streaming-near.png` | 96.4% | 48.49 | near 视角（流式收敛，细簇） |
| `1059-streaming-far.png` | 10.7% | 20.66 | far 视角（流式收敛，粗簇） |
| `1059-streaming-budget-2mb.png` | 13.7% | 21.95 | 2 MB 预算不足场景（受预算约束的驻留/画面） |
| `1059-static-default.png` | 18.4% | 23.75 | `?streaming=0` 静态整包加载 + HUD 对照 |
| `1059-static-render.png` | 12.9% | 18.07 | 静态整包隐藏 HUD 仅渲染画面 |

> 因网络/环境限制，本批截图未提交进仓库（AGENTS.md §18.2）；PR 评论按 §18.3 记录截图绝对路径/尺寸/像素统计/生成方式。合并后可在 GitHub Pages 预览页使用公开 URL 复验（新增示例页 `packages/feng3d/examples/src/renderer/VirtualMeshStreamingDemo.html` → 合并后 `https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html`；本批未部署，链接以合并后部署为准）。

**Phase B 浏览器验收（2026-12-17；headless Chrome 159 / NVIDIA ampere / Windows；`scripts/verify-virtual-mesh-streaming-phaseb.mjs` 40/40 PASS（历史，含 10M+）；新增流式画质开关 A2 场景后本地无 10M+ 资产 **35/35 PASS**、含 10M+ 为 52/52；原始报告 [benchmarks/1059b-streaming-phaseb-browser.json](./benchmarks/1059b-streaming-phaseb-browser.json)）**

环境：Chrome 159.0.8154.60（Playwright headless，`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox`）、适配器 nvidia/ampere（仅 vendor/architecture，不写具体型号）、视口：世界场景 1440×840 DPR=1、大资产场景 1280×720 DPR=1、单次运行。命令：
`node scripts/verify-virtual-mesh-streaming-phaseb.mjs --out tmp/vm-streaming-phaseb --report-json docs/benchmarks/1059b-streaming-phaseb-browser.json --large-asset <citadel_1024.vgc 路径>`（大资产临时复制至 `examples/resources/virtual-mesh/`，测后自动删除、不入库）。

| 场景 | 实测 |
|---|---:|
| 世界流式默认（`VirtualMeshWorldDemo.html?streaming=1&budget=8&feedbackInterval=2`，`world_demo.vwp1` 92,480 B） | 3 资产 / 4 贴图 / 3 实例全部流式；Range 13 次**全部 206**（0 次 200、0 失败）；wire 92,303 B；世界前缀 2 次；资产引导/RootData/贴图/slice 世界偏移映射全部命中 rangeLog；三 runtime 收敛 `[true,true,true]` |
| 三 runtime Worker/页池/反馈（同场景） | 每 runtime worker 模式 4 workers；解码任务 2/1/1；**主线程解码 0 ms**；页池容量 151/504/278 槽，驻留 3/1/1；feedback 每 runtime 3 次 GPU 回读（~212–215 ms 合计，含 headless 队列映射开销），CPU 兜底 0；`small_16` ghost 旁路祖先 3；0 console/page/validation/requestFailed error |
| 世界流式视角切换（far → default） | 远/回默认视角均 `[true,true,true]` 收敛；默认/远/仅渲染截图非背景 14.2% / 11.1% / 11.7% |
| 世界流式 vs 静态整包渲染（隐藏 HUD，1440×840） | 强差异像素 3,220 / 1,209,600 = **0.266%**，差异像素 0.271%，平均绝对差 0.399（仅边缘/抗锯齿差异，布局与实例变换一致；`streamingAsset + instanceTransform` 生效） |
| 错误隔离（Playwright 注入第二资产区间 HTTP 500） | 仅 `two_components` 打开失败（`assetErrors` 1 条），打开资产 2/3、runtime 2、其余两 runtime 收敛 `[true,true]`、继续渲染；应用级 console/page/validation error 0（注入 500 由浏览器自身产生 2 条预期资源错误，单独记录） |
| 流式回退（世界缺失 + `fallback=citadel_128.vgm`） | 流式 `attempted=true/active=false`（`range-unsupported`，因缺失资源被站点回退为 HTML 200）；回退单资产静态加载 200 页 / 196,608 三角；0 error |
| 10M+ 收敛配置（`citadel_1024.vgc` 62,818,296 B，sha256 `d003add9…`，12,582,912 源三角 / 11,708 页 / 2,927 slice，VGC1 v1.1 VMR3；`budget=96&ringSize=32768&workers=4&feedbackInterval=4&feedbackThrottle=adaptive&ghost=1`） | **收敛**；首帧 feedback 823.8 ms、首页驻留 882.4 ms、收敛 1,864.6 ms；Range 482 次**全部 206**、wire **15,388,696 B（资产的 24.5%）**、0 次 200/失败；Worker 484 任务、**主线程解码 0 ms**；页池 96 MB 预算 / 1,396 槽（72,104 B/槽）/ 驻留 1,396、需求 761、命中率 **93.0%**、淘汰 10、deferred 0、拒绝 0；feedback 回读 27 次 / 跳过 65 帧 / 有效间隔 8 帧 / 自适应增大 3；ghost 旁路祖先 21,510 / 边 3,443,102 / 最大深度 12；自动旋转 120 帧 rAF p50 18.8 ms / p95 57.8 ms，提交 p50/p95 可查报告；JS heap 355 MB，GPU deviceTotalMemory 138.9 MB；0 error |
| 10M+ 压力预算（同资产 `budget=32&ringSize=32768`；容量 465 槽 < 默认视角需求 ~1,141 页） | **预算内有界、如实未收敛**：驻留 465/465、峰值 465、安装 17,108、淘汰 16,643、deferred 13,500、命中率 35.0%；Range 7,416 次（demo rangeLog 上限 6,000 条全部 206）、wire 195,097,169 B；Worker 7,411 任务 / 主线程 0 ms；rAF p50 17.9 ms / p95 23.9 ms；JS heap 329 MB、GPU 71.8 MB；0 error；暴露大场景默认 `ringSize=2048` 截断导致需求漂移与低预算 churn 风险（`ringSize=32768` 可稳定反馈；churn 抑制留 Phase C） |
| 主站 Pages Range 复核（2026-12-17T05:02:28Z，Node fetch） | 入口 `https://feng3d-labs.github.io/feng3d/preview/` 200；`.../engine/src/renderer/VirtualMeshStreamingDemo.html` 200、`VirtualMeshWorldDemo.html` 200；`.vgc` `/virtual-mesh/citadel_128.vgc`（1,254,817 B VGC1 v1.1）Range `bytes=0-255` → **206** `Content-Range: bytes 0-255/1254817`；`.vwp1` `/virtual-mesh/world/world_demo.vwp1`（92,480 B）Range → **206** `Content-Range: bytes 0-255/92480`；主站当前为既有静态 WorldDemo/StreamingDemo，Phase B `?streaming=1` 页面与 10M+ 资产待合并后部署（Draft PR 未提供预览，未虚报） |

**Phase B Node 基准（`scripts/bench-virtual-mesh-streaming-phaseb.mjs`；[benchmarks/1059b-streaming-phaseb.json](./benchmarks/1059b-streaming-phaseb.json) / [.csv](./benchmarks/1059b-streaming-phaseb.csv)）**

| 指标（`citadel_128` 8 MB 预算） | 固定槽位预分配 | 共享 4 KB 块页池 | 收益 |
|---|---:|---:|---:|
| 页尺寸口径（200 页，payload + 实际解包渲染字节） | 200 × 64,528 B = 12,905,600 B | 实际 10,614,384 B（4 KB 块向上取整） | 实际/固定 = 0.8225× |
| 8 MB 预算可容纳页数 | 129 槽（预分配 8,324,112 B） | **153 页**（贪心上界 158；用 2,043/2,048 块、8,368,128 B） | **+18.6% 页容量** |
| 同页数（153 页）显存占用 | 9,872,784 B | 8,368,128 B | 省 **1,504,656 B / 15.24%** |
| 需求=全部 200 页循环 5 轮稳态命中率 | 129/200 = 64.5%（容量口径） | **76.5%**（LRU 压测，稳态驻留 ~148–154 页） | +12.0 pp |

| ghost-ancestor bypass（citadel_128 叶子页选择：93 页 / 1,660 簇） | 数值 |
|---|---:|
| ghost bypass 计划页 / 保守祖先闭包计划页 | 93 / 199（跳过 106 页） |
| 跳过祖先 4 KB 块字节 / 占闭包比例 | 5,754,880 B / **52.25%** |
| 旁路边 / 最大 ghost 深度 / `blockedPages` | 3,395 / 7 / **0**（非阻塞） |

| feedback 回读降频模拟（150 帧，每次回读 40 ms；活跃 1–20、空读 21–59、新需求 60–150 持续） | reads | 总回读 ms | 相对 fixed-2 省 | 新需求发现延迟 |
|---|---:|---:|---:|---:|
| fixed-2 | 75 | 3,000 | — | 1 帧 / 16.7 ms |
| fixed-4 | 37 | 1,480 | 50.67% | 3 帧 / 50 ms |
| adaptive(1..16, target 12 ms, idleBackoff) | 12 | 480 | **84.00%** | 3 帧 / 50 ms |
| adaptive + `notifyActivity` | 14 | 560 | 81.33% | 0 帧 / 0 ms |

| 多资产多实例 DAG 驻留（`world_demo.vwp1`，3 资产 × 2 实例，全部页） | 数值 |
|---|---:|
| 唯一页 / 总引用 / 共享页 / 省去重复引用 | 6 / 12 / 6 / **6** |
| 多根根页 / ghost 旁路祖先 | 3 / 3 |

**AC 达成状态 / 证据表（issue #1059 正文；整体部分达成，#1059 保持 OPEN）**

| AC | 证据 | 状态 |
|---|---|---|
| 多模型/超大场景可在显存预算内稳定浏览，加载时延与页命中率有量化记录 | Phase A 单资产 `citadel_128` 8 MB 收敛/6 MB 视角切换/2 MB 如实不收敛；Phase B 多资产 `world_demo.vwp1` 3 资产/4 贴图/3 实例并发 Range 流式（13×206、3 runtime 收敛、0 error、与静态渲染强差异 0.266%）；**10M+ `citadel_1024`（12.58M 源三角/11,708 页/62.8 MB）96 MB 预算真实浏览器收敛**（1.86 s、482×206、wire 15.39 MB/24.5%、命中 93.0%、主线程解码 0 ms、ghost 21,510 祖先）；32 MB 压力预算有界不超容量但如实未收敛（churn 16,643/deferred 13,500）；共享 4 KB 池逻辑层量化（8 MB 153 页 vs 固定 129、同页省 15.24%、LRU 命中 76.5% vs 64.5%）；bench JSON/CSV 齐全 | **部分达成 / 未闭合**：多资产与 10M+ 浏览器预算内浏览/量化已达成；跨 runtime 统一 GPU 4 KB 缓冲区装配、32 MB 低预算 churn 抑制、大场景默认 ring 容量自适应留 Phase C |
| Range 请求、Worker 解码、页池淘汰与反馈闭环有可重复 demo 与测试 | Phase A `virtual-mesh-streaming-demo.mjs` 28/28；Phase B `verify-virtual-mesh-streaming-phaseb.mjs` **40/40**（世界 VWP1 Range 206/Content-Range/偏移映射、Worker/主线程 0、页池/反馈/ghost、错误隔离、回退、10M+ 96 MB 收敛 + 32 MB 压力）；Node bench + 组合 JSON/CSV；`streamingPhaseB.spec.ts` 12 条 + 既有 8 文件 36 条 + bench spec；真实 Range server + Worker 池 + 页池 + mock ring 端到端 bit-exact；主站 Pages VGC/VWP1 Range 206 复核 | ✅（Phase B 多资产/世界/10M+ 闭环可重复；GPU 共享 arena 真实显存 e2e 留 Phase C） |
| 与原型最小闭环无缝切换，非流式静态加载路径保留为回退 | Phase A 默认关闭 `streaming`/非 VGC/200 整包/错误回退；Phase B 世界探测 200 整包→`range-unsupported` 整包静态、非 VWP1→`not-vwp1`、单资产 500 错误隔离（其余资产继续/可回退）、`?streaming=0` 静态 WorldDemo 回归与流式渲染对照（强差异 0.266%）；既有示例 `StreamingDemo`/`WorldDemo`/`Metrics` 默认路径语义未改 | ✅（静态/世界回退与错误隔离保留；Phase B 示例与 10M+ 仅在本地/headless 验证，Draft PR 预览未部署） |

## 9. 与 #1075 / VM 参考流式实现对照与口径差异

> **当前口径声明（2026-12-22）**：§9 对照表、§9.4（Phase E）、§9.5（Phase E2）为对应阶段交付时的历史快照；§9.6 为 Phase F 交付记录（其中 §9.6.3 计数为 Phase F 当批历史快照）；**当前计数与 Phase F-A 跨资产引导前缀桥接（opt-in，默认关闭）统一以 §9.7 为准**（§9.6 的跨变换实例四流共享能力/量化仍有效，不再按实例独立）。

> 参考来源：VM 参考仓（`webgpu-virtual-mesh` @ `563e2b04`，外部只读参考副本）的 `streaming-manager.ts`、`static-range-source.ts`、`dag-residency.ts`、`gpu-pool.ts`、`shared-pool.ts`、`decode-pool.ts`——仅阅读思路，**未复制代码**；许可按非商用口径记录，不阻断。

| 维度 | VM 参考实现（仅借鉴思路） | 本批 feng3d Phase A + Phase B | 可比性/口径差异 |
|---|---|---|---|
| 元数据/传输 | 每资产 `.vmt3.gz`/世界 `.wmeta.gz`；`VgsGapPageCache` + 合并/间隙 Range planner（远程/本地分策略） | VGC1 单文件自包含（2 次引导前缀 Range + slice 固定 4 页）；Phase B VWP1 世界包：世界前缀 2 次 + 每资产引导 2 次 + slice/贴图按世界绝对偏移 Range（`rangePlan()` 映射/`rangeLog()` 审计）；slice 字节 LRU + 在途合并；`Range`/`?r=` 两模式；**Phase D：Worker 内 fetch（同一 206/Content-Range 校验）+ `planSliceSpans` 多段合并（默认 gap ≤256 B / ≤8 slice / ≤512 KiB），10M+ 96 MB 合并多 slice span（约 160 次 Range vs Phase C 477，精确值见 pinned report）** | **部分可对照**：已有多段合并 Range 与 Worker 内 fetch；Phase E 已补 RTT 自适应 HTTP/2 gap planner + 资产级跨 slice 合并 + 桥接间隙缓存（单测覆盖，本场景 `bridgedSlices=0` 未命中）+ `world.fetchDecodePages` 世界级规划 API；**Phase E2 已把浏览器世界运行时接入世界级 planner/调度器（§9.5：`worldPlanCalls=6`、A/B 省 6×206/422,257 B）、跨资产 span 合并（低延迟 VWP1 资产间间隙含引导前缀未触发，单测显式覆盖）与小世界资产引导合并（world_demo 8×206，省 5 次）**；**Phase F 已实现四流（vertexPos/vertexNormal/indices/payload）跨变换实例 GPU 共享（§9.6）**；真正未做项：更深 GPU 虚拟地址/多级页表/显存回收查询、旋转/非均匀缩放实例变换、大世界跨资产引导前缀的跨 span 持久缓存复用（**请求级桥接已由 Phase F-A §9.7 以 opt-in 实现，默认关闭**） |
| 世界包 | `WMT1` 元数据捆绑 + 独立 `.vgs`/`.wtex`；多世界 demo | Phase A VWP1 静态整包 + Range 规划 API；Phase B `openVwp1StreamingWorld` 多资产并发流式（3 资产/4 贴图/3 实例 browser 13×206；单资产失败隔离/取消/回退）+ `MultiAssetDagResidency` 多实例去重/引用计数；不复制 WMT1/WTX1，不互转 | **格式独立、仅对照能力**：VWP1 自包含与 WMT1 外链口径不同；世界级 GPU 单场景共享页池/统一 arena 留 Phase C |
| Worker 解码 | 共享 decode pool，Worker 内 fetch+decode，多线程 VGS1/VMZ8 解码 | 共享 decode pool（Phase C：跨资产/世界共享 Worker）；**Phase D：Worker 内 fetch + 合并 Range + 解码**（`fetch-decode-slices` 协议，复用 `createHttpRangeSource`/`decodeVgcSliceRange`；主线程拉取/解码保留为回退；10M+ 96 MB Worker 约 156–163×206 / 0 回退 / 主线程解码 0 ms，精确值见 §9.3.2 与 pinned report）；取消/重建/降级；世界 `fetchDecodePages` 跨资产按 slice 并发调度（主线程并发上限） | **部分可对照**：已对齐 Worker 内 fetch+decode（4 Worker 共用，浏览器实测）；**Phase E2 浏览器世界运行时已由 `streaming-controller.ts` 经世界页调度器接入 `world.fetchDecodePages`/`planWorldSliceSpans`（§9.5：`worldPlanCalls=6`、`worldDedupedPages=39`、Worker fetch 16×206/0 回退/主线程 0 ms）；跨资产 span 走主线程一次 Range + 各资产 Worker 解码（单测 bit-exact）；`?worldPlanner=0` 保留按资产直调回退** |
| GPU 页池 | 4 KB 块跨资产共享 arena、页表/加载帧缓冲、`updateLastUsedFromGpu` 反馈、优先级/邻页合并淘汰 | Phase A 单资产固定槽位 arena（`slotBytes` 预算）；Phase B 逻辑共享 4 KB 块 arena + 跨资产/多实例共享页池（best-fit/合并/引用计数/LRU/回收 + 真实页尺寸量化：8 MB 153 页 vs 固定 129、同页省 15.24%、LRU 命中 76.5% vs 64.5%）；**GPU 侧仍每 runtime 独立预分配 arena**（未把共享页池块偏移接入统一 GPU 缓冲区） | **部分可对照、GPU 侧不可直接对比**：VM 已落地共享 GPU 4 KB 块；本批共享池为逻辑分配/回收/引用计数 + 回调注入，统一 GPU 缓冲区跨 runtime 偏移装配留 Phase C；预算/吞吐口径不同 |
| 反馈 | GPU feedback ring + 读回 `updateLastUsedFromGpu` 驱动驻留/淘汰 | TSL compute feedback pass（reset 清零 ring/计数 + finalize 后写 pageId+1）+ `webgpu.readBuffer` 异步回读 + CPU 参考兜底；ring 默认 `min(2048,max(64,totalClusters))`（Phase B 发现大场景需配置 `ringSize=32768`）；Phase B feedback 降频 `fixed`/`adaptive` + 空闲退避（模拟 40 ms/次：adaptive 12 次/480 ms 省 84%，需求发现延迟 3 帧/50 ms；`notifyActivity` 延迟 0）；`citadel_1024` 96 MB：29 回读/跳过 62 帧/有效间隔 8 | **思路一致、实现独立**：回读耗时（headless 40–70 ms/次）与 ring 容量/帧频为本批自有口径；VM 未见公开同口径降频数据 |
| DAG 驻留 | `DagResidencyState`：groupReady/ghost bypass/forceRefine 位图状态机，跳过 20–34% 中间祖先下载 | Phase A 页级父子 DAG + 选层最小必要集 + 可选父页闭包 + `maxPages` 截断；Phase B `planResidencyWithGhostBypass`/`GhostAncestorTracker`/控制器统计（缺失祖先不阻塞、不强制下载、后代不被错误淘汰；citadel_128 叶子页 93 vs 闭包 199、跳过 106 祖先/52.25% 块字节/3395 边/最大深度 7/blocked 0）+ `MultiAssetDagResidency` 多资产多根/多实例引用计数（world_demo 3×2 实例 unique 6/refs 12/省 6） | **思路一致、实现独立**：本批页级图由簇/组元数据推导；ghost 跳过比例（52.25% 叶子选择场景）为页级口径，与 VM「20–34% 中间祖先下载」场景/选择口径不同，**不可直接横比**；multi-root groupReady 位图状态机未做 |
| 指标口径 | VM 宣传 787 FPS（GPU 耗时换算）/ 池 36–56 MB 等为 VM 场景/硬件口径 | 本批全部为同一 Windows 机 + headless Chrome 159 实测 wall-clock：Phase A `citadel_128` 1280×720 单次；Phase B 世界场景 1440×840、大资产 1280×720；`citadel_1024` 96 MB 收敛 rAF p50 18.8 ms / p95 57.8 ms、首屏反馈 823.8 ms、收敛 1.86 s；Phase A 静态整包 `citadel_128` 解码 125.5 ms 本机快于流式总收敛 550 ms（小资产无网络/解析优势，流式收益在显存预算与主线程零解码） | **不可比**：资产/格式/硬件/测量协议均不同；不得横向引用 VM 数字作为本批性能结论 |

## 9.1 证据与截图（pr-screenshots）

- 本地截图（headless Playwright，不提交仓库；AGENTS.md §18.2）：`tmp/vm-streaming-phaseb/` 下 7 张 PNG（`1059b-world-streaming-default.png` 1440×840 nonBg 14.2%、`1059b-world-streaming-far.png` 11.1%、`1059b-world-streaming-render.png` 11.7%、`1059b-world-static-render.png` 11.6%、`1059b-world-streaming-error-isolation.png` 13.8%、`1059b-large-streaming-converged-96mb.png` 1280×720 nonBg 21.6%、`1059b-large-streaming-pressure-32mb.png` 15.3%）；均由 `scripts/verify-virtual-mesh-streaming-phaseb.mjs` 生成，像素统计见浏览器报告 JSON。
- 证据上传 `pr-screenshots` 分支 `1059b/`（commit-pinned raw 链接见 PR 正文/评论；本地副本不提交）；Phase B 报告 `docs/benchmarks/1059b-streaming-phaseb-browser.json` / `1059b-streaming-phaseb.{json,csv}` 随源码提交（已脱敏，无本机绝对路径）。

## 9.2 #1059 Phase C（跨 runtime 统一 GPU 4 KB 页池 / 自适应 ring / 准入 / 共享解码池 / 并行贴图）

### 9.2.1 能力与实现

| 能力 | 实现位置 | 要点与默认值 |
|---|---|---|
| 跨 runtime 统一 GPU 4 KB 页池（核心） | `GPU/shared-gpu-page-pool.ts`、`logic/VirtualMeshStreamingSetup.ts`、`logic/VirtualMeshRuntime.ts`、`VirtualMeshWorldDemo.ts` | 受 M1 着色器单 `vertBase` 索引约束，vertexPos（vec4，4 KB 块 = 256 顶点）、vertexNormal（同顶点块号，缓冲 = pos/4）、indices（4 KB 块 = 1024 u32 词）与 payload 分属统一分配的多条 GPUBuffer，**跨 runtime/多资产共享同一预算与缓冲区**；页按实际页字节分配连续 4 KB 块，簇 `geom.vertBase/indexBaseWord` 指向块基址，哑页块 0 保留；`SharedPageArena` 块复用、确定性 LRU（全局跨 owner、跳过 pinned/引用/受保护页）、`acquire/releaseRefOwner` 引用计数、owner 命名空间与 `onUpload/onEvict` 接线；默认流比例 `vertex 0.50（pos 0.40 + normal 0.10）/ indices 0.24 / payload 0.26`，可用 `streamShares` 覆盖或用 `recommendSharedGpuStreamShares(extents)` 按真实页数据推荐；`SharedGpuPagePool.retainPayload=false` 可关闭 payload 留存；无 GPU（Node）以同一布局在 ArrayBuffer 镜像上确定性校验；**回退**：不传 `sharedGpuPool` / `?sharedGpu=0` 维持每 runtime 独立 arena（保守路径）。WebGPU 绑定边界：各流 binding offset=0、整缓冲绑定；总缓冲受 `maxStorageBufferBindingSize`/`maxBufferSize` 限制（超出构造抛明确错误）；共享缓冲在池 dispose 时释放自身持有，View 管线/绑定组缓存生命周期见 §9.2.3 |
| feedback ring 大场景自适应/上限 | `streaming/feedback-ring.ts`、`logic/VirtualMeshStreamingSetup.ts`、`streaming/streaming-controller.ts`、`shaders/tsl/feedback.ts`、`VirtualMeshRuntime.ts` | 缺省（未显式 `feedbackRingSize`）启用自适应：初始 `nextPow2(totalClusters × 0.125)` 夹在 `[minSize, maxSize]`（`minSize` 默认 `min(2048, max(64, totalClusters))`，`maxSize` 默认 `65536` 且按 64 对齐），着色器/缓冲容量 `min(maxSize, nextPow2(totalClusters))`；ring 与 `feedbackCount` 合并到同一 u32 缓冲区（count 词位于 256 B 对齐偏移，**单次 readBuffer** 同时取 ring+count）；`count > 当前有效容量` 判截断 → `applyFeedbackOverflow` 至少翻倍/按 count 取 2 的幂扩容直至容量上限并触发 uniform 重算；仍超过容量时用 CPU 参考需求并集补全（`feedbackOverflowCpuBlend` 默认 true）；显式 `feedbackRingSize` 保持固定模式；`feedbackRingAdaptive=false` 回退旧默认 `min(2048, max(64, totalClusters))`；统计：`feedbackRingSize/feedbackRingCapacity/feedbackRingAdaptive/feedbackRingOverflowFrames/feedbackRingExpansions/feedbackMaxFeedbackCount/feedbackCpuBlendFrames/feedbackCpuBlendTouches` |
| 32 MB 低预算准入/背压/可见集保护 | `streaming/streaming-controller.ts`（`admissionControl`）、`VirtualMeshStreamingOptions.admissionControl` | 选项 `{ enabled, maxRequestsPerPump?, protectDemand?（默认 true）, evictionCooldownFrames?（默认 30，0 关闭）, prioritize?: 'cluster-count'\|'page-id'\|'none' }`；每轮 pump：缺页过滤冷却页 → 按簇数/页优先排序 → 仅准入「空槽 + 可淘汰的非需求/非在途/非常驻页」数量（可叠加每轮配额）→ 只把驻留需求页+本轮准入页交给 `planAndEvict`；安装时保护当前需求驻留页/准入页/在途页（不可被淘汰），无槽拒绝计 `admissionRejectedNoSlot` 并冷却；统计 `admissionEnabled/Frames/Admitted/Deferred/CooldownSkipped/RejectedNoSlot/lastDemandResidentPages/lastDemandCoverage`。运行时 API 默认关闭（显式 opt-in）；`VirtualMeshStreamingDemo` 对 **16–48 MB 预算（含 32 MB 压力档）默认开启**（`?admission=1/0`、`?admissionCooldown=`、`?admissionMaxRequests=`），<16 MB 保持关闭以兼容 Phase A 极小预算 demo 口径；`VirtualMeshWorldDemo` 对 ≤48 MB 默认开启（`?admission=0/1`） |
| 共享 decode pool | `streaming/worker-decode-pool.ts`、`worker-protocol.ts`、`decode-worker-runtime.ts`、`streaming-loader.ts`、`world-streaming.ts` | `createSharedWorkerDecodePool(options)`（`createWorkerDecodePool` 的超集）按 `assetId` 在 Worker 内保存多资产状态/码本（协议消息可选 `assetId`，缺省保持单资产兼容）；`bindAsset(assetId)` 返回资产句柄（`initAsset/decodeSlice/decodeRootPage/stats`）；`openVwp1StreamingWorld` 缺省创建**世界级共享池**（`decodePoolWorkerCount` 为池 Worker 总数、`decodePoolAssetCount` 为已初始化资产数），可选 `sharedWorkerPool` 供多世界/重复实例复用（外部池不被世界 dispose）；资产句柄 dispose 不销毁共享池；Worker 不可用/初始化失败/`workerCount=0` 降级主线程（仍按 assetId 正确解码），`allowMainThreadFallback:false` 抛错；世界统计新增 `decodePoolShared/decodePoolMode/decodePoolWorkerCount/decodePoolAssetCount/decodePoolTotalJobs`。**边界**：主线程 Range 拉取保留为主线程回退路径；**Phase D 已补 Worker 内 fetch + 多段合并 Range（§9.3）** |
| 世界贴图并行 Range | `streaming/world-streaming.ts`（`loadAllTextures`/`loadTexture`） | `OpenVwp1StreamingOptions.textureConcurrency`（默认 4；1 = 顺序兼容）；受限并发加载未加载 VTC1 贴图，失败保留首个错误并停止新派发、abort 检查；统计 `textureLoadMs/texturePeakConcurrent/textureConcurrency`；`VirtualMeshWorldDemo ?texConcurrency=` 可配；请求数/字节与顺序一致（每贴图一次世界绝对偏移 Range 206） |
| 浏览器报告可追溯元数据 | `scripts/verify-virtual-mesh-streaming-phasec.mjs`、`scripts/bench-virtual-mesh-streaming-phasec.mjs` | 报告 meta 含 `gitHead`/`workingTreeDirty`/`command`/`node`/`platform`/`arch`/`browserVersion`/`chromePath`（仅文件名）/`adapter`/`url`/`largeAsset`（文件名/大小/sha256）/时序；证据 JSON 不写本机绝对路径；`docs/benchmarks/1059c-streaming-phasec-browser.json`（42 项检查）与 `1059c-streaming-phasec.{json,csv}`（Node 基准 + 浏览器摘要合并） |

### 9.2.2 量化与验收（win32/x64 · Node v22.24.0 · headless Chrome 159.0.8154.60 单机单次；WebGPU/WebGL adapter 仅识别为 nvidia/ampere，具体型号与 device 未暴露；浏览器报告 `docs/benchmarks/1059c-streaming-phasec-browser.json` 42/42 PASS；Node 基准 `docs/benchmarks/1059c-streaming-phasec.{json,csv}`；`citadel_1024.vgc` 62,818,296 B / sha256 `d003add9…` 本地临时复制测后删除、不入库）

> **口径边界**：独立 arena 25,215,876 B 与独立 Worker 12 是仓库内基线（Phase B 独立 arena / 3 资产×4 Worker 口径），不泛化为完整 VM 或线上对比；全部数据为单机单次 headless 实测，贴图并发 4（4 请求单次结果）不外推通用性能；dispose 后 `usedBytes=13,312 B` 仅为三流块 0 哑页块占用（见下表），不是完整显存释放证明。

| 场景 / 指标 | 实测 |
|---|---|
| WorldDemo `?streaming=1&budget=8` 共享 GPU 4 KB 页池 | 3 资产/3 runtime 收敛 `[true,true,true]`；13×206 全 Range、0 console/page/validation error；池 `gpuBufferBytes=8,383,488 B`（≤8 MB；pos 3,223,552 / normal 805,888 / indices 2,097,152 / payload 2,256,896）· owners 3 · resident 5 · installs 5 · evictions 0 · budgetExhausted 0 · usedBytes 176,128 B；各 runtime `memory.sharedGpuArena=true`、`sharedGpuPoolBytes=8,383,488`、`sharedGpuOwnerUsedBytes` 105,036 / 328 / 18,116、`sharedGpuPoolOwners=3` |
| GPU 页映射与内容正确性（真实 GPU 回读） | 3 owner 根页布局关系 `vertBase*16=vertexPosByteOffset`、`vertBase*4=vertexNormalByteOffset`、`indexBaseWord*4=indicesByteOffset`、`payloadByteOffset=blockStart*4096` 全部成立；全局各流块区间不重叠（块 0 哑页保留）且不越界；逐字节回读对比离线解码+解包+实例变换：small_16 9,904/2,476/5,372/7,008 B、cube 128/32/72/96 B、two_components 7,632/1,908/4,224/4,352 B **mismatches=0** |
| 统一池 vs 每 runtime 独立 arena（WorldDemo 8 MB） | 独立 arena 3 runtime 合计 **25,215,876 B**（payload 15,335,424 + render 9,880,452）vs 统一 GPU 池 **8,383,488 B** → 省 **16,832,388 B（66.75%）**；每 runtime 另加自身簇元数据/反馈 ring（3 runtime 簇元数据合计 4,704 B）；渲染画面隐藏 HUD 逐像素对照 **strongDiff=0 / diffPixels=0** |
| 释放（池自有资源） | `dispose()` 后**共享池自有资源已释放**：`residentPages=0`、`owners=0`、三流 `usedBlocks=1`（仅哑页块）、`usedBytes=13,312 B`、`fragmentation=0`、无残留 owner；**`usedBytes=13,312 B` 构成**：vertex 块 0 哑页 = vertexPos 4,096 B + vertexNormal 1,024 B = 5,120 B、indices 块 0 哑页 = 4,096 B、payload 块 0 哑页 = 4,096 B，合计 **13,312 B**（块 0 为着色器安全保留，不属于可回收页）；设备侧剩余约 25.5 MB（`bufferMemory 27,753,196→25,496,300 B`、`bufferCount 67→66`）由引擎 View 管线/绑定组缓存持有至后续重建/GC；**整机无泄漏未由本次单次快照证明**（仅证明池自身持有与页块已归零） |
| 共享 Worker 解码池 / 贴图并行 | 世界 3 资产共享 **4** 个 Worker（独立池口径 3×4=12 为仓库内基线，−66.7%）；资产句柄 3、任务 4、主线程解码 0 ms；贴图并发 4 峰值 4 / 请求 4 / 字节 57,600 / `textureLoadMs=11.1 ms`；`?texConcurrency=1` 顺序回退峰值 1 / 请求 4 / 字节 57,600 / 16.3 ms（4 请求单次本地小贴图结果，仅量级参考、不外推通用性能） |
| citadel_128 统一 GPU 4 KB 池容量（Node 基准，真实页尺寸） | 固定槽位 8 MB = **129** 槽（slotBytes 64,528）；统一 GPU 池按推荐流比例（vertex 0.5047 / indices 0.2369 / payload 0.2584）在 8 MB 内装 **138** 页（+**6.98%**，usedBytes 8,285,184），同页数省 **6.96%**；**口径边界**：Phase B 逻辑合并 4 KB 池为 153 页/+18.6%，GPU 侧因单 `vertBase` 约束需按流分缓冲并各自 4 KB 取整 + 固定流容量分区，故真实 GPU 池收益收敛为 +6.98%/+6.96%，但仍优于固定槽位且支持跨 runtime 共享整块缓冲 |
| feedback ring 自适应策略（Node + 10M+ 浏览器） | citadel_1024 `totalClusters=226,443` → 初始 **32,768** / 容量 **65,536**（默认 2,048 会每帧丢弃 18,380−2,048=16,332 条 = 88.86% 条目）；readback 单次 131,076 B（旧 8,196 B）、clear 1,025 workgroups（旧 33）；浏览器 96 MB 默认不传 `ringSize`：`ring 32768/65536`、`feedbackMaxFeedbackCount=19,168`、`overflow=0`、`expansions=0`；32 MB 压力同样 overflow=0 |
| 10M+ `citadel_1024` 96 MB 默认自适应 ring 收敛 | `?streaming=1&budget=96&admission=1`（**不传 ringSize**）：收敛 true（firstConverged **2,616.8 ms**）；需求 723 / 驻留 1,394/1,396 槽 / 淘汰 0 / deferred 0；Range 477 次全部 206、wire **15,264,420 B**；Worker 479 任务 / 主线程解码 **0 ms**；0 error；截图 `tmp/vm-streaming-phasec-final/1059c-large-streaming-converged-96mb-adaptive-ring.png` |
| 10M+ `citadel_1024` 32 MB 压力：admission=0 基线 | 未收敛（如实）：容量 465 槽 vs 需求 1,280 页；installs 10,687 / **淘汰 10,222** / deferred 8,588 / coverage 0.363；Range **4,684** 次全部 206、wire **124,362,236 B**；0 error |
| 10M+ `citadel_1024` 32 MB 压力：admission=1（默认 16–48 MB 启用） | 仍未收敛（如实：需求 1,296 > 465 槽，不虚报）但 churn 大幅收敛：installs 510 / **淘汰 45（−99.56%）** / deferred 36,853 / admitted 509 / cooldown 41 / coverage 0.358；Range **330 次（−92.95%）** 全部 206、wire **11,505,525 B（−90.75%）**；Worker 329 任务 / 主线程解码 0 ms；0 error；截图 `tmp/vm-streaming-phasec-final/1059c-large-streaming-pressure-32mb-admission-on.png` |
| Node 准入 churn 模型（citadel_128 2 MB / 80 页需求 / 20 轮 pump） | baseline：淘汰 608 / installs 640 / 请求 640 / deferred 352；admission：淘汰 **0（−100%）** / installs 32 / 请求 32（−95%）/ deferred 960 / coverage 0.4 / converged=false |
| 回归与兼容 | Phase B 浏览器脚本（无大资产）**35/35 PASS**；Phase A 流式 demo 回归见 §7/命令；回退路径（`?sharedGpu=0` 独立 arena、`?texConcurrency=1` 顺序贴图、Worker 不可用主线程降级、非 VGC/200 整包/404 静态回退）保留；既有 `virtual-mesh` 单测全通过（含新增 `streamingPhaseC.spec.ts` 9 条） |

### 9.2.3 配置、测试与证据

- **新增/扩展 API（`@feng3d/virtual-mesh` 导出）**：`createSharedGpuPagePool`、`recommendSharedGpuStreamShares`、`createSharedGpuPagePoolAdapter` 及类型 `SharedGpuPagePool`/`SharedGpuStreamingPagePoolAdapter`/`SharedGpuPageLayout`/`SharedGpuPageUploadEvent`/`SharedGpuPageEvictEvent`/`SharedGpuPagePoolStats` 等；`VirtualMeshStreamingOptions.sharedGpuPool/sharedGpuOwnerId/feedbackRingAdaptive/feedbackRingMinSize/feedbackRingMaxSize/feedbackOverflowCpuBlend/admissionControl`；`VirtualMeshStreamingStats.feedbackRingCapacity/feedbackRingAdaptive/sharedGpuOwnerId` 与 `memory.sharedGpuArena/sharedGpuPoolBytes/sharedGpuUsedBytes/sharedGpuOwnerUsedBytes/sharedGpuPoolOwners`；控制器统计 `feedbackRingSize/feedbackRingCapacity/feedbackRingOverflowFrames/feedbackRingExpansions/feedbackMaxFeedbackCount/feedbackCpuBlendFrames/feedbackCpuBlendTouches/admissionEnabled/admissionFrames/admissionAdmitted/admissionDeferred/admissionCooldownSkipped/admissionRejectedNoSlot/lastDemandResidentPages/lastDemandCoverage`；`computeFeedbackRingPolicy`/`growFeedbackRingSize`；`createSharedWorkerDecodePool`/`WorkerDecodePool.initAssetFor/bindAsset/assetCount`；`OpenVwp1StreamingOptions.sharedWorkerPool/textureConcurrency` 与世界统计 `decodePool*`/`texture*`。
- **示例参数**：`VirtualMeshWorldDemo ?streaming=1` 默认 `sharedGpu=1`（`?sharedGpu=0` 回退独立 arena）、`admission` 默认 ≤48 MB 开、`?admission=0/1`、`?admissionCooldown=30`、`?texConcurrency=4`、`?ringSize=`（缺省自适应）；调试 API 新增 `getSharedGpuPoolStats/getLastDisposedSharedGpuPoolStats/getSharedDecodePoolStats/getSharedGpuPageLayout/readSharedGpuStream/verifySharedGpuPageContent/getDeviceBufferStats/dispose` 与快照 `sharedGpuPool/sharedDecodePool`。`VirtualMeshStreamingDemo` 新增 `?admission=1/0`、`?admissionCooldown=`、`?admissionMaxRequests=`（16–48 MB 默认开）与 HUD ring 自适应/准入统计。
- **命令（干净 clone 可复现）**：
  ```bash
  npx vitest run packages/virtual-mesh
  node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasec \
       --report-json docs/benchmarks/1059c-streaming-phasec-browser.json \
       --large-asset <citadel_1024.vgc>    # 省略 --large-asset 跳过 10M+ 场景并如实标注
  node scripts/bench-virtual-mesh-streaming-phasec.mjs \
       --out docs/benchmarks/1059c-streaming-phasec.json \
       --csv docs/benchmarks/1059c-streaming-phasec.csv \
       --browser-report docs/benchmarks/1059c-streaming-phasec-browser.json
  ```
- **新增测试**：`packages/virtual-mesh/test/streamingPhaseC.spec.ts`（9 条：ring 策略/显式与旧默认/容量上限、`growFeedbackRingSize`、控制器截断扩容+CPU 并集、低预算准入 churn 对照、统一 GPU 池布局/内容/淘汰复用/引用计数/多 owner 共享预算/无泄漏、适配器+双 runtime 并发流式、共享 Worker 单池多资产 bit-exact/句柄释放、共享池降级主线程、世界共享解码池+贴图并行/顺序回退）；`streamingPhaseCEdge.spec.ts`（12 条：池参数校验/推荐流比例/零顶点页/无牺牲页 budget-exhausted/引用保护/复位/读写回读、适配器全部方法与映射淘汰、SharedPagePool 补充 API、准入优先级/配额/冷却/无槽拒绝/关闭 CPU 并集、ring 超容量关闭并集、waitForConverged 轮询延迟、共享 Worker root 解码/禁止降级抛错/释放后错误、世界贴图缓存/预取消/并发 clamp/空取页/外部 AbortSignal）；`streamingPhaseCBench.spec.ts`（默认 skip，环境变量 `VM_STREAMING_PHASEC_BENCH_OUT` 触发）。
- **截图（headless Playwright，1280×720/1440×840，输出 `tmp/vm-streaming-phasec/` 或最终 `tmp/vm-streaming-phasec-final/`，不提交仓库）**：`1059c-world-shared-gpu.png`（1440×840 nonBg 17.5%）、`1059c-world-shared-gpu-render.png`（14.0%）、`1059c-world-independent-hud.png`（17.2%）、`1059c-world-independent-render.png`（14.0%）、`1059c-world-textures-sequential.png`（17.5%）、`1059c-large-streaming-converged-96mb-adaptive-ring.png`（1280×720 nonBg 21.6%）、`1059c-large-streaming-pressure-32mb-admission-off.png`（15.8%）、`1059c-large-streaming-pressure-32mb-admission-on.png`（15.9%）；像素统计见浏览器报告 JSON；因网络/环境限制未提交进仓库，PR 评论按 AGENTS §18.3 记录或上传 `pr-screenshots` 分支（commit-pinned raw 链接）。

### 9.2.4 AC 闭合表（Phase C 部分；#1059 仍 OPEN）

| AC（issue #1059） | Phase C 证据 | 状态 |
|---|---|---|
| 多模型/超大场景可在显存预算内稳定浏览，加载时延与页命中率有量化记录 | 世界多资产统一 GPU 4 KB 页池 3 runtime 收敛/内容逐字节一致/0 error/独立 arena 回退；10M+ 96 MB 默认自适应 ring 收敛（2,616.8 ms / 477×206 / 15,264,420 B wire / 主线程 0 ms / 淘汰 0）；32 MB 压力准入后淘汰 45（−99.56%）、Range 330（−92.95%）、wire 11.51 MB（−90.75%）、**如实未收敛**（需求 1,296 > 465 槽）；显存量化（统一池 8.38 MB vs 仓库内独立基线 25.22 MB = −66.75%；citadel_128 统一池 138 页 vs 固定 129 槽 +6.98%） | **部分达成 / 未闭合**：统一 GPU 池/10M+ 默认 ring 收敛/32 MB churn 改善与量化已达成；32 MB 需求 > 容量仍不收敛（预算/LOD 降级 carry-over）；更深 GPU 虚拟地址/显存、跨 GPU/移动端矩阵未做 |
| Range 请求、Worker 解码、页池淘汰与反馈闭环有可重复 demo 与测试 | **Phase C 明列机制范围内条件达成**：统一 GPU 4KB 页池 + 真实回读 e2e、自适应 ring、共享 Worker 解码池、贴图并发 Range 已交付并有 Phase C 浏览器 42/42 + 单测；Phase B 回归 35/35、Phase A 回归 28/28；Range 206/Content-Range/回退保留 | **Phase C 明列机制范围内条件达成**（非全 AC 闭合）：**32 MB 需求 1,296 > 465 槽仍不收敛**；Worker 内 fetch/多段合并 Range、更深 GPU 虚拟地址/显存、跨 GPU/移动端、同资产不同变换去重未做 → carry-over 并列 |
| 与原型最小闭环无缝切换，非流式静态加载路径保留为回退 | 回退路径保留并按下方「AC-3 回退路径映射」逐项对应到具体测试名/报告项（Phase A 28/28、Phase B 35/35、Phase C 42/42 与单测；独立 arena、顺序贴图、Worker 不可用主线程降级、无 WebGPU、非 VGC、200 整包/非 VWP1/404、缺失资产、默认关闭静态路径）；PR 预览已线上验证（meta sha=head、入口/目标页 200、资产 Range 206、线上 0 error、旧预览 200） | **条件达成**（回退路径有直接测试/报告项映射，不写无条件 ✅；主站 Pages 待合并后复验） |

**AC × Phase C 对照表（已交付证据 / 未完成 carry-over / 是否闭合）**

| AC | 已交付证据 | 未完成 carry-over | 是否闭合 |
|---|---|---|---|
| AC-1 多模型/超大场景预算内稳定浏览 + 量化 | 统一 GPU 4KB 页池世界 3 runtime 收敛/真实回读 0 mismatch/布局不重叠/渲染 strongDiff=0；10M+ 96 MB 默认 ring 收敛（2,616.8 ms / 477×206 / 15.26 MB wire / 主线程 0 ms）；32 MB 准入淘汰 −99.56%/Range −92.95%/wire −90.75%；citadel_128 统一池 138 页 vs 129 槽 +6.98% | 32 MB 需求 1,296 > 465 槽仍不收敛（预算感知 LOD/阈值降级）；更深 GPU 虚拟地址/显存；跨 GPU/移动端矩阵 | 部分达成 / 未闭合 |
| AC-2 Range/Worker/页池淘汰/反馈闭环可重复 demo 与测试（Phase C 明列机制） | 统一 GPU 4KB 页池 + 真实回读 e2e、自适应 ring、共享 Worker 解码池、贴图并发 Range；Phase C 42/42、Phase B 35/35、Phase A 28/28、单测 21 条新增 | **32 MB 不收敛**；Worker 内 fetch/多段合并 Range；更深 GPU 虚拟地址/显存；跨 GPU/移动端；同资产不同变换去重 | Phase C 明列机制范围内条件达成（非全 AC 闭合） |
| AC-3 与原型最小闭环无缝切换、静态路径回退 | 下方「AC-3 回退路径映射」逐项测试/报告项；PR 预览线上验证（meta sha=head/入口/WorldDemo/StreamingDemo/Range 206/0 error/旧预览 200） | 主站 Pages 合并后复验；更广 GPU/移动端/浏览器回退矩阵 | 条件达成 |

**AC-3 回退路径映射（具体测试名/报告项与断言要点）**

| 回退路径 | 具体测试名/报告项 | 断言要点 |
|---|---|---|
| `?sharedGpu=0` 每 runtime 独立 arena 回退 | Phase C `verify-virtual-mesh-streaming-phasec.mjs` 42/42：`worldIndependent.convergedAndErrors`、`worldIndependent.fallbackArenas`、`worldIndependent.savedVsShared`、`worldIndependent.renderMatchesShared`（报告 `scenarios.worldStreamingIndependent`） | `memory.sharedGpuArena=false`、payload/render arena >0、`sharedGpuPool=null`；3 runtime 收敛、13×206、0 error；渲染与共享池 `strongDiff=0` |
| `?texConcurrency=1` 贴图顺序回退 | Phase C `worldTextures.sequentialFallback`（`scenarios.worldTexturesCompare.sequential`）；单测 `streamingPhaseC.spec.ts`「世界包共享解码池 + 贴图并行 Range（峰值并发受控、可顺序回退）」 | `concurrency=1`、`peak=1`、`requests=4`、字节与并行一致 |
| Worker 不可用/初始化失败 → 主线程解码回退 | 单测 `streamingPhaseC.spec.ts`「共享池降级/回退：Worker 不可用或初始化失败时降级主线程解码（仍按 assetId 正确解码）」；`streamingWorkerPool.spec.ts`「主线程降级：workerCount=0 / 无 Worker 环境 / createWorker 抛出 / 禁止降级时初始化报错」；`streamingEdge.spec.ts`「Worker 初始化 onerror：允许降级切主线程；严格模式初始化失败；空消息默认文案」「在途取消后旧 Worker 迟到响应被忽略；重复 initAsset 终止旧 Worker；默认无 Worker 环境降级」；`streamingController.spec.ts`「根页解码与 workerCount=0 主线程降级路径可用（root decode bit-exact、mainThreadDecodeMs 统计）」；`streamingPhaseCEdge.spec.ts`「共享 Worker 池禁止降级：初始化全部失败时 initAsset 抛错」 | 允许降级时按 assetId 正确解码/主线程 bit-exact；严格模式/全部失败抛出明确错误 |
| 无 WebGPU 提示回退 | Phase A `scripts/virtual-mesh-streaming-demo.mjs` 28/28：`no-webgpu.fallback-prompt` | `?no-webgpu=1`：`isFallback=true`、`isReady=false`、banner 显示 WebGPU 不可用提示、不白屏崩溃 |
| 非 VGC1 资产整包静态回退 | Phase A `fallback.vgm-static`、`fallback.vgm-no-errors`；单测 `streamingController.spec.ts`「重试与降级：503 重试后成功；Range 不可用/非 VGC/404 回退结果；永久失败记录错误不抛；取消；query 模式」；`streamingEdge.spec.ts`「openVgcStreamingAsset：非 VGC / 第一阶段 200 / 第二阶段 200 / 404 分支」；`streamingRange.spec.ts`「probe/bootstap 端到端（真实服务器）：VGC 前缀 / 非 VGC 回退 / Range 不支持整包回退」 | 非 VGC `.vgm` → `kind=static-vgm`/`active=false`/`asset-not-vgc`、0 error；非 VGC/200/404 回退/错误分支正确 |
| Range 不可用（200 整包）/ 非 VWP1（`not-vwp1`）/ 404 无服务世界与资产回退 | 单测 `streamingPhaseB.spec.ts`「错误隔离：单资产 Range 失败不拖垮其他资产；isolateAssetErrors=false 抛错；fallback（200 整包/非 VWP1/404）」；`streamingRange.spec.ts`「HttpRangeSource：206 校验/Content-Range 不匹配不重试/200 整包回退/416/404/重试/取消/超时/query 模式」「真实 Range 静态服务器：206/Content-Range/首尾 slice/416/HEAD/?r=/200 回退与请求日志」；`streamingSliceSource.spec.ts`「服务端 200 整包回退：从整包切出 slice（fullFallbacks 统计）；404 失败计数」；`streamingEdge.spec.ts`「切片源：LRU 淘汰/超大不缓存/整包回退长度校验/失败清理」「probeVgcHeader / bootstrapVgcStreaming：200 整包与第二阶段 200 降级/非法 Content-Range」；Phase B `verify-virtual-mesh-streaming-phaseb.mjs` 35/35：`fallback.ready`/`fallback.streamingInactive`/`fallback.singleAssetRendered`/`fallback.errors0`（世界缺失/回退单资产静态）与 `isolation.ready`/`isolation.oneAssetFailed`/`isolation.otherAssetsContinue`/`isolation.errors0`（单资产 500 错误隔离） | 200 整包→`range-unsupported` 整包静态、非 VWP1→`not-vwp1`、404 抛错/隔离；单资产失败其他继续 |
| 缺失资产网格回退 | Phase A `missing-asset.mesh-fallback` | 缺失资产 → `isFallback=true`、标题「虚拟几何不可用，已回退到现有网格渲染路径」 |
| 默认 `streaming` 关闭 / 静态路径保留 | Phase A `static.contrast`/`static.no-errors`/`pixel.streaming-vs-static`；Phase B `world.staticCompare`/`flags.staticParity`/`flags.staticErrors0`；Phase A/B/C 回归 | 默认关闭/静态整包/静态与流式像素对照/0 error 保持 |

> 说明：现有证据已能直接映射上述回退路径，本轮新 head 为 docs-only，不新增源码/测试；如后续需要补充更细回退测试，作为 carry-over 另开变更。

**Phase C 剩余 / 风险映射**：① 32 MB 仍不收敛——需预算感知 LOD/阈值降级或需求分桶到页级选择（后续 carry-over）；② GPU 页池按流固定容量分区与 4 KB 取整限制容量收益（Phase B 逻辑合并 +18.6% → 真实 GPU +6.98%）；可用 `recommendSharedGpuStreamShares` 缓解，进一步可研究单缓冲多视图/改簇结构携带独立 normal 基址；③ 同资产多实例不同 `instanceTransform` 不做页面内容跨 runtime 去重（owner 命名空间隔离；池提供引用计数 API 并已测试），只共享缓冲区与预算；④ device `bufferMemory` 在 View 管线/绑定组缓存释放前不完全回落（池页块/自身持有已归零，无逻辑泄漏；`usedBytes=13,312 B` 仅哑页块，非完整显存释放证明）；⑤ Worker 内 fetch、HTTP/2 多段合并 Range/gap planner、引导合并未做；⑥ 更深 GPU 虚拟地址/真实显存查询/跨 GPU/移动端矩阵归后续 #1059 carry-over / #1063 / #1065 Phase C。**其中 ① 与 ⑤ 已由 Phase D（§9.3）落地：32/36 MB 预算感知 LOD 收敛、Worker 内 fetch + 多段合并 Range；仍留 ②③④⑥ 与真实素材/AVIF 默认等。**

## 9.3 #1059 Phase D（Worker 内 fetch + 多段合并 Range / 预算感知 LOD 紧预算收敛）

### 9.3.1 能力与实现

| 能力 | 实现位置 | 要点与默认值 |
|---|---|---|
| Worker 内 fetch + 合并 Range span | `streaming/worker-protocol.ts`、`decode-worker-runtime.ts`、`worker-decode-pool.ts`、`streaming-loader.ts` | 新协议 `fetch-decode-slices`（url/rangeMode/重试/超时/expectedTotal/rangeStart-rangeEnd/`slices[{sliceIndex,relativeOffset,byteLength}]`）→ `decoded-fetched-slices`（逐 slice 解码页 Transferable + `fetchMs/decodeMs/requests[]/wireBytes/fullResponse`）；Worker 内复用 `createHttpRangeSource`（同一 206/Content-Range/total/重试/200 整包语义）与 `decodeVgcSliceRange`（与整包 bit-exact）；`init` 带 `probeFetch:true` 能力握手，`supportsWorkerFetch()`/`stats().workerFetchSupported` 可证；`fetchDecodeSliceSpan` 走 Worker 队列/取消/重建；相对 asset URL 由主线程按页面基准解析为绝对 URL 再传 Worker；Worker 不可用/失败回退主线程拉取（`workerFetchFallback` 默认 true，计 `workerFetchFallbacks` 与 `workerFetchLastError`）。 |
| 多段合并 Range | `streaming/slice-source.ts`（`planSliceSpans` / `fetchSliceBundle`）、`streaming-controller.ts`、`streaming-loader.ts` | `planSliceSpans` 按字节区间把相邻/近邻 slice 合并为 span（默认 `maxGapBytes=256`、`maxSlices=8`、`maxBytes=512 KiB`，可配 `rangeMergeGapBytes/rangeMergeMaxSlices/rangeMergeMaxBytes`）；主线程路径 `fetchSliceBundle` 一次 Range 取回多 slice 后切分并写入 slice LRU/在途去重；Worker 路径直接把 span 交给 Worker 内 fetch+解码；控制器按 slice 合并批次并发（`maxConcurrentSlices`）；统计 `rangeSpansRequested/mergedRangeRequests/mergedSlices`、`workerFetchRequests/Bytes/206/fullResponses/failures/fallbacks/fetchMs`、`rangeRequestsFromMainThread/rangeBytesFromMainThread`。边界：世界包 `fetchDecodePages` 仍按 slice 任务派发，跨 slice 合并主要收益在单资产控制器批次；HTTP/2 gap planner/引导合并未做。 |
| 预算感知 LOD / 阈值降级 | `streaming/streaming-controller.ts`（`budgetLod` 选项 + 统计）、`logic/VirtualMeshStreamingSetup.ts`（CPU 参考估算）、`logic/VirtualMeshRuntime.ts`（`budgetLodScale`） | 选项 `{ enabled, targetFill?（默认 0.9）, maxScale?（16）, growFactor?（1.5）, shrinkFactor?（1.25）, shrinkStableFrames?（60） }`；控制器每轮 pump 用 `estimateDemandPagesForScale(scale)`（`cullReference` + `planResidencyForSelection`，按倍率缓存）在 `[currentScale, maxScale]` 先外推再二分为「页面估算 ≤ capacitySlots×targetFill」的最小倍率，运行时 `cull uniform` 阈值 = `scene.errorThresholdPx × budgetLodScale`，递增响应式 tick 触发重选层；阈值变更当轮不请求旧需求缺页、等下一帧反馈（`budgetLodAwaitingFrame`）；仅在需求长期 ≤ target×0.6 连续 60 轮才回落（回差防抖）；统计 `budgetLodEnabled/Scale/TargetPages/EstimatedPages/Upgrades/Downgrades/Frames/AwaitingFrame`；运行时/示例默认：准入开启且预算 ≤48 MB 时启用（`?budgetLod=1/0`、`?budgetLodMaxScale=` 可覆盖）；96 MB 预算默认不启用保持 Phase C 口径。 |
| 示例与统计 | `VirtualMeshStreamingDemo.ts`、`VirtualMeshWorldDemo.ts` | StreamingDemo 新增 `?budgetLod=1/0`、`?budgetLodMaxScale=`、`?workerFetch=0/1`、`?merge=0/1`、`?mergeMaxSlices=`、`?mergeGapBytes=`；HUD 显示阈值倍率/升级/等帧、Worker fetch 请求/字节/回退/耗时、合并 span 与 slice；WorldDemo `?workerFetch=0` 回退主线程拉取。`VirtualMeshStreamingOptions` 新增 `budgetLod/workerFetch/workerFetchFallback/rangeMerge*`；`VirtualMeshStreamingStats` 新增 `workerFetch{enabled,requests,bytes,status206,fullResponses,failures,fallbacks,fetchMs,lastError}/rangeSpansRequested/mergedRangeRequests/mergedSlices/rangeRequestsFromMainThread/rangeBytesFromMainThread`。 |

### 9.3.2 量化与验收（win32/x64 · Node v22.24.0 · headless Chrome 159.0.8154.60 单机单次；adapter 仅识别为 nvidia/ampere；`citadel_1024.vgc` 62,818,296 B / sha256 `d003add9…` 本地临时复制测后删除、不入库；报告 [benchmarks/1059d-streaming-phased-browser.json](./benchmarks/1059d-streaming-phased-browser.json) **63/63 PASS** 与 [.csv](./benchmarks/1059d-streaming-phased.csv)）

> **口径边界**：`citadel_1024` = 12,582,912 源三角 / 11,708 页 / 226,443 簇；默认视角、1280×720 DPR=1、4 Worker、自适应 ring 32768/65536、bootstrap 2 次 Range 共 3,003,181 B（计入总请求/字节）；所有数字为本机单次 headless 实测，VM 数字仅参考不直接横比；成功路径 `workerFetchFallbacks=0`。

| 场景 / 指标 | 实测（跨运行稳定值；逐次耗时/96 MB 计数/像素以 pinned report 为准） |
|---|---|
| 10M+ 96 MB（1,396 槽）`budgetLod=0`（Phase C 口径，现启用 Worker fetch+合并） | 收敛约 1.6–2.4 s 量级；容量 1,396 槽；Range 约 158–165 次（主线程 2 + Worker 约 156–163×206，0 回退；Phase C 477 次）；wire 约 15.4–15.5 MB；合并多 slice span（精确值见 pinned report）；主线程解码 **0 ms**；0 error（驻留/耗时/逐次请求以 pinned report 为准） |
| 10M+ 32 MB `admission=0&budgetLod=0` 基线 | 未收敛（如实）：容量 465 槽、驻留 465；0 error；淘汰/Range/wire 逐次微变，以 pinned report 为准 |
| 10M+ 32 MB `admission=1&budgetLod=0`（Phase C 对照） | 仍未收敛（如实：需求约 1,290 > 465 槽）但 churn 大降：容量 465、驻留 465、主线程解码 0 ms、0 error；淘汰约 40–45 / Range 约 150 次 / wire 约 11.5 MB（逐次微变，以 pinned report 为准） |
| 10M+ 32 MB `admission=1&budgetLod=1`（Phase D 收敛） | 收敛约 1.3–1.7 s（需求约 290–300 ≤ 目标 418 ≤ 容量 465）；阈值倍率 **3.485×**（1 次升级，CPU 估算 418 = 目标）；驻留 **448/465**、installs 448、**淘汰 0**、deferred 0、coverage **1.0**；Range **64 次**（主线程 2 + Worker **62×206**，0 回退）、wire **7,917,191 B**（Worker 4,914,010 B）；合并 **28 span / 142 slice**；主线程解码 **0 ms**；0 error |
| 10M+ 36 MB `admission=1&budgetLod=1` | 收敛约 1.3–1.7 s；阈值倍率 **3.142×**（目标 470 / 估算 467）；驻留 499/523、installs 499、**淘汰 0**、deferred 0；Range 约 **68–69 次**（Worker 约 66–67×206）、wire 约 **8.2–8.3 MB**（逐次微变，精确值见 pinned report）；合并 **32 span / 154 slice**；主线程解码 0 ms；0 error |
| 画质回退量化（同相机默认视角静止帧，1280×720） | 32 MB LOD vs 96 MB 参考强差异约 2%；36 MB LOD vs 96 MB 约 2%；viewProjection 哈希一致（同相机）；可见集完整、0 error（逐像素统计见 pinned report 与 §9.3.3） |

> **合并 #1102（渲染冲刺 A）集成说明**：已合入 master `f05df3ba8` 的 GTAO（2-pass 半分辨率，替代 Phase C SSAO）、阴影默认 2048²（1024² 回退）、真实照片级 PBR 素材 + AVIF 运行时/回退（详见 [virtual-mesh-parity-render.md](./virtual-mesh-parity-render.md)）；这些增量与 Phase D 的 Worker fetch/多段合并 Range/预算感知 LOD 互不覆盖，`WORLD_SCENE_OPTIONS` 静态/流式共用，GTAO/阴影/AVIF 参数在流式路径沿用；本轮最终 head 在合并后重跑 10M+ 63/63（检查含世界回归 + 10M+ 96/32/36 MB + 画质/相机静态帧）。
| 回归与验收 | `verify-virtual-mesh-streaming-phasec.mjs --large-asset <citadel_1024.vgc>` **63/63 PASS**（含 WorldDemo 统一 GPU 池/独立 arena 回退/贴图顺序回退/共享解码池回归与 10M+ 96/32/36 MB 对照 + 画质检查）；合并 master #1102（渲染冲刺 A：GTAO/2048² 阴影/真实 PBR+AVIF，+2 文件 16 单测）与 #1101 Phase D（`streamingPhaseD.spec.ts` 5 条：预算 LOD 收敛/分片规划/主线程合并 Range/Worker fetch bit-exact/Worker fetch 失败回退）后，`virtual-mesh` **48 文件（44 passed + 4 skipped 基准）/ 356 passed + 4 skipped**，全仓 **489 文件（485 passed + 4 skipped）/ 5,237 passed + 5 skipped（5,242）**（本机 Windows 已知无关 `gateExitCodesRoster` EBUSY 环境抖动除外，CI Linux 以实际 run 为准）；Phase A 28/28、Phase B 35/35 为作者本地运行（不在 CI/pinned 证据内，仅作者自述） |

### 9.3.3 测试、命令与证据

- **新增测试**：`packages/virtual-mesh/test/streamingPhaseD.spec.ts` 5 条：① 预算感知 LOD（需求超容量 → 估算求最小倍率、阈值变更当轮不拉旧缺页、下一轮按新需求收敛）；② `planSliceSpans` 合并/间隙/数量/字节拆分；③ 主线程 `fetchSliceBundle` 连续 slice 合并 1 次 206 + 页载荷 bit-exact + 统计；④ Worker 内 fetch + 合并 Range（真实 Range 服务器 + 假 Worker 执行同一 `startDecodeWorker` 运行时）：`workerFetchSupported/requests=1/206=1/mergedSlices=3/rangeRequestsTotal=3` + 页载荷 bit-exact；⑤ Worker 内 fetch 失败回退主线程拉取（`workerFetchFallbacks≥1`、主线程合并成功、bit-exact）。
- **覆盖范围**：`streamingPhaseD` 覆盖合并规划/主线程合并/Worker fetch 协议与失败回退；LOD 阈值估算在 Node 用 estimator 注入验证，真实 CPU 参考估算与 GPU 选层收敛由 headless Chrome 10M+ 验收覆盖（`VirtualMeshStreamingSetup` 依赖真实 device/View，Node 单测边界同 Phase C）。
- **命令**：
  ```bash
  npx vitest run packages/virtual-mesh
  node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phased \
       --large-asset <citadel_1024.vgc> \
       --report-json tmp/vm-streaming-phased/report.json
  ```
- **截图（headless Playwright，不提交仓库；输出 `tmp/vm-streaming-phased/`，共 15 张 PNG + report.json + run.log）**：静态帧为默认视角、隐藏 HUD/诊断/状态浮层的同相机画面（viewProjection 哈希一致）：`1059c-large-streaming-converged-96mb-adaptive-ring-static.png`、`1059c-large-streaming-pressure-32mb-budget-lod-on-static.png`、`1059c-large-streaming-tight-36mb-budget-lod-on-static.png`、`1059c-large-streaming-pressure-32mb-admission-on-static.png`（未收敛对照）、`1059c-large-streaming-pressure-32mb-admission-off-static.png`（无准入基线）；以及自动旋转帧 5 张与世界回归截图 5 张（1440×840）。逐张像素统计/哈希见 pinned report 与 `docs/benchmarks/1059d-streaming-phased.csv`。证据副本上传 `pr-screenshots` 分支 `1059d/`（commit-pinned raw 链接见 PR 正文；run.log 已脱敏 Chrome 路径为 `chrome.exe`）。

### 9.3.4 AC 更新（#1059 仍 OPEN）

| AC（issue #1059） | Phase D 更新证据 | 状态 |
|---|---|---|
| 多模型/超大场景可在显存预算内稳定浏览，加载时延与页命中率有量化记录 | 10M+ 96 MB 收敛约 1.6–2.4 s 量级（Worker fetch+合并 Range 约 158–165 次 / 主线程 0 ms）；**32 MB 收敛约 1.3–1.7 s（0 淘汰 / 64×206 / 7.92 MB / 需求约 290–300 ≤ 465 槽 / 覆盖率 1.0）**；**36 MB 收敛约 1.3–1.7 s（0 淘汰 / Worker 约 66–67×206 / wire 约 8.2–8.3 MB）**；画质回退强差异约 2%（32 vs 96 MB）；32 MB 准入-only 对照仍如实未收敛 | **部分达成 / 未闭合**：紧预算收敛已达成；更深 GPU 虚拟地址/显存、跨 GPU/移动端矩阵、同资产不同变换页面去重未做 |
| Range 请求、Worker 解码、页池淘汰与反馈闭环有可重复 demo 与测试 | **Worker 内 fetch + 多段合并 Range 已交付**：10M+ 96 MB Worker 约 156–163×206（0 回退）/合并多 slice span（精确值见 pinned report）；32 MB LOD Worker 62×206 / 合并 28 span 142 slice；主线程回退路径单测可证；浏览器 63/63 + 单测全通过（精确值见 pinned report；Phase A 28/28、Phase B 35/35 为作者本地运行、仅作者自述） | **Phase D 明列机制范围内条件达成**（非全 AC 闭合）：世界包跨 slice 合并有限、HTTP/2 gap planner/引导合并、同资产不同变换去重未做 |
| 与原型最小闭环无缝切换，非流式静态加载路径保留为回退 | 新增 Worker 内 fetch 失败回退主线程拉取单测 + 既有回退路径全部回归通过（63/63） | **条件达成** |

## 9.4 #1059 Phase E（HTTP/2 gap planner / 资产级跨 slice 合并 + `world.fetchDecodePages` 世界级规划 API / 同资产多实例解码共享 / 真实 2K PBR 世界包）（Phase E 历史快照，2026-12-18；当前口径见 §9.7 Phase F-A）

> **历史快照说明**：本节为 Phase E 交付时口径（75/75 项、旧评估包 5,976,512 B / sha `3216698a…`）；当前口径以 §9.7 Phase F-A 为准（Phase F 基线见 §9.6：2026-12-22，78/78 PASS，`world_eval.vwp1` 5,976,448 B / sha `3c142f16…`）。

### 9.4.1 能力与实现

| 能力 | 实现位置 | 要点与默认值 |
|---|---|---|
| HTTP/2 gap planner（RTT 自适应） | `streaming/range-gap-policy.ts`、`streaming/slice-source.ts`、`streaming/streaming-loader.ts` | `resolveRangeGapPolicy`：低延迟（RTT < 28 ms）`h2-parallel` 只合并对齐相邻 slice（gap ≤ 64 B = VGC1 64 B 对齐填充）、单 span ≤ 192 KiB；中延迟（28–95 ms）gap ≤ 8 KiB / 320 KiB；高延迟（≥ 95 ms）gap ≤ 24 KiB / 384 KiB；显式 `rangeMergeGapBytes/MaxSlices/MaxBytes` 覆盖为静态合并（默认 256 B / 8 / 512 KiB，保持 Phase D 口径）。`sliceSource` 以 EWMA（0.65/0.35）记录实际 Range fetch 耗时（主线程 `fetchSpan/fetchFromRange` + Worker 路径 `noteFetchMs`），`gapPolicy()`/`mergeOptions()` 动态返回当前策略；统计 `rangeRttMs/rangeRttSamples/maxGapBytes/maxBytes/gapPolicyMode/gapRttTier/gapPolicyAdaptive`。入口：`openVwp1StreamingWorld({ rangeGapAdaptive })`（缺省未显式 gap 时开启）、`openVgcStreamingAsset({ rangeGapAdaptive })`（单资产默认关）、`VirtualMeshStreamingOptions.rangeGapAdaptive`；WorldDemo `?rangeGap=0` 回退静态。 |
| 桥接间隙缓存（gap cache） | `streaming/slice-source.ts` | 合并 span 覆盖的未请求完整 slice（对齐/桥接间隙）在 206 响应内直接切出写入 slice LRU（`bridgedSlices/gapBytesFetched/bridgedCacheHits`），后续请求该 slice 0 Range 命中；`full` 200 回退不桥接。**本批浏览器世界评估场景 `bridgedSlices=0`（间隙未命中）；20 span/94 slice 与共享收益不归因于桥接间隙缓存**；单测覆盖高 RTT 桥接与后续 0 Range 命中。 |
| 世界级跨 slice 缺口规划（`world.fetchDecodePages` API + 单测；Phase E2 已接入浏览器世界运行时，见 §9.5） | `streaming/range-gap-planner.ts`、`streaming/world-streaming.ts` | `planWorldSliceSpans`：一次 `world.fetchDecodePages` 内的缺失页按 `(assetId, sliceIndex)` 去重、按首次请求顺序设优先级；逐资产合并相邻/近邻 slice 为 span（遵守该资产 `gapPolicy()`），按全局优先级（min requestRank → span 字节数升序）执行；命中 `pageCache` 的页单独走零网络缓存在前、根页任务在前；`Vwp1WorldDecodeResult` 新增 `plannedSpans/mergedSpans/mergedSlices/gapBytes/dedupedPages/requestedPages/requestedSlices`；世界统计新增 `rangeGapAdaptive/rangeGapMode/rangeGapRttTier/rangeRttMs/rangeMaxGapBytes/rangeMaxBytes/bridgedSlices/gapBytesFetched/bridgedCacheHits/worldPlanCalls/worldPlannedSpans/worldMergedSpans/worldMergedSlices/worldGapBytesPlanned/worldDedupedPages/worldRequestedPages/worldRequestedSlices`。Worker 内 fetch/解码复用 Phase D `fetchDecodeSliceSpan`；回退路径保留。**Phase E 时边界（现已被 Phase E2 部分关闭，见 §9.5）**：Phase E 交付时浏览器世界运行时仍由 `streaming-controller.ts` 直调 `asset.fetchDecodePages`（世界评估 `worldPlan*` 计数为 0，20 span/94 slice 为资产级 `mergedRangeRequests/mergedSlices`）；**Phase E2 已把运行时经 `world-page-scheduler` 接入 `world.fetchDecodePages`/`planWorldSliceSpans`，评估包 `worldPlanCalls=6 / worldPlannedSpans=16 / worldMergedSpans=10（55 slice）/ worldDedupedPages=39 / worldRequestedPages=151`**；跨资产 span 合并与资产引导合并已在 §9.5 实现（低延迟 VWP1 资产间间隙含引导前缀，评估包未触发跨资产 slice 合并，单测显式覆盖）。 |
| 同资产多实例共享流式资产 | `VirtualMeshStreamingOptions.disposeAssetOnDispose`、`VirtualMeshWorldDemo.ts` | 世界示例默认（`?shareAssets=0` 回退旧行为）同一资产多实例复用同一个流式资产（共享 slice LRU/解码页缓存/Worker 解码池/并发在途去重），`disposeAssetOnDispose:false` 由世界统一释放；实例变换/簇解包/GPU 上传仍按实例独立（`sharedGpuOwnerId` 各自命名空间、共享 GPU 4 KB 页池同一预算）。量化：`citadel_128` 两实例（不同平移/缩放）共享后网络 Range 约 44–48→40–45 次、节省约 1–8 次 / 约 92.7 KB（约 **−2.9%～−3.0%**），**以浏览器 network/instanceShare 口径为准**；画面强差异 **0 px**、同相机 viewProjection 哈希一致（`afcd4dd7…`），GPU 已用字节/驻留页一致（327 页 / 21,404,672 B）；GPU 页/上传跨不同变换实例去重未做（实例变换在 CPU 解包阶段烘焙，属 #1059 carry-over）。 |
| 统计口径（P2-2 对账） | `VirtualMeshWorldDemo.ts`、`verify-virtual-mesh-streaming-phasec.mjs` | `world.stats()` 仅汇总主 `streamingWorld`（3 资产，`worldStatsScope=primaryStreamingWorldOnly`）；同资产多实例回退（`?shareAssets=0`）额外打开的 `extraStreamingWorlds` 通过 `getStreamingSnapshot().extraWorlds` 单独上报，验收脚本在 report 的 `worldEval.shared/unshared.worldStatsReconciliation` 中给出 `primary + extraWorlds = combined` 与 Playwright `network` 对账（`matchesNetwork=true` 为通过条件，unshared 主约 33–37 次/2.42 MB + extra 约 11 次/723 KB = network 约 44–48 次/约 3.15 MB，逐次以 pinned report 为准）。同资产共享收益以 `network/instanceShare` 口径为准，`worldStats` 主 world 值不作为该收益的独立佐证。 |
| 真实 2K PBR 经 VWP1/world streaming（历史基线 #1105 合并前） | `world-streaming.ts`（`loadAllTextures` 并行 Range + `decodeVtc1`） | 本地构建 `world_real_eval.vwp1`（Khronos DamagedHelmet CC-BY-4.0 四通道 2K VTC1 + citadel_128/small_16）：4 张贴图按世界绝对偏移并行 Range 206，共 14,680,320 B，`textureLoadMs` 约 0.5 s 量级、并发峰值 4、0 error、主线程几何解码 0 ms；**历史边界（#1105 合并前）**：VWP1 容器仍为 VTC1（2K VTC1 由真实 PNG/AVIF 离线转换）；当轮世界贴图解码 `decodeVtc1` 仍在主线程，AVIF 直存 VWP1/BC 直传世界贴图/Worker 贴图解码当轮未做（历史口径；#1105 已补齐 Worker 贴图解码与全通道 BC 直传世界贴图，剩余 AVIF 直存 VWP1/AVIF→BC 等，见 §9.5）；真实素材与大资产仅本地评估、不入库。 |

### 9.4.2 量化与验收（win32/x64 · Node v22.24.0 · headless Chrome 159.0.8154.60 单机单次；adapter 仅识别为 nvidia/ampere；本地评估世界包不入库、测后删除）

- **世界多 slice 评估包（Phase E 历史基线；Phase E2 重建本地包与新口径见 §9.5）**（本地 `world_eval.vwp1` 5,976,512 B / sha256 `3216698a…`：`citadel_128` ×2 实例 + `citadel_256` + `small_16` + 4 张 128² VTC1，3 资产 / 4 实例；64 MB 预算）：4/4 runtime 收敛、0 error；网络 **约 40–45 次全部 206**（0 整包/0 失败）、wire 约 **3.05 MB**；**资产级合并约 20 span / 90–96 slice**（`mergedRangeRequests/mergedSlices`；Phase E 时运行时未接入世界级 planner，Phase E2 已接入并产出世界级计数，见 §9.5）；自适应 gap（低/中/高档位，本批 RTT 约 2–5 ms）；Worker 内 fetch **约 27–33×206 / 0 回退**；主线程解码 **0 ms**；**`bridgedSlices=0`（桥接间隙缓存已实现/单测覆盖，本场景未命中）**；共享 GPU 4 KB 池 owners=4 / 驻留 327 页 / 已用 21,404,672 B / 0 淘汰；静态帧非背景 319,875 px（26.44%，像素哈希 `7daaeac1…`）。
- **同资产多实例 A/B**（`?shareAssets=0` 回退）：网络 Range 约 44–48→40–45 次、节省约 1–8 次 / 约 92.7 KB（约 −2.9%～−3.0%，**以浏览器 network/instanceShare 口径为准**）；`worldStats` 仅主 `streamingWorld`（不含 `extraStreamingWorlds`），报告 `worldStatsReconciliation` 对账 `primary + extraWorlds = combined = network`（`matchesNetwork=true`；unshared 主约 33–37 次/2.42 MB + extra 约 11 次/723 KB = network 约 44–48 次/约 3.15 MB，逐次以 pinned report 为准）；静态帧强差异 **0 px**（两路径同像素哈希）、同相机哈希一致（`afcd4dd7…`）；GPU 池 327 页 / 21,404,672 B 两路径一致（边界见 §9.4.1）。
- **真实 2K PBR 世界包**（本地 `world_real_eval.vwp1` 15,963,968 B / sha256 `b825362b…`：citadel_128 + small_16 + DamagedHelmet 2K 四通道 VTC1 14,680,320 B，CC-BY-4.0 仅本地）：2/2 runtime 收敛、0 error；网络 **17 次全部 206**；世界贴图 **4×206 / 14,680,320 B**、峰值并发 4、`textureLoadMs` 约 0.5 s 量级（逐次约 500–600 ms，精确值以 pinned report 为准）；Worker fetch 7×206 / 0 回退、主线程几何解码 0 ms；静态帧非背景 117,905 px（9.75%，像素哈希 `a1fc6b0d…`）。
- **10M+ 回归**：最终 clean head 复跑 `verify-virtual-mesh-streaming-phasec.mjs --large-asset <citadel_1024.vgc> --eval-world ... --eval-real-world ...` **75/75 PASS**（含 Phase D 96/32/36 MB、世界回归与本轮新增 12 项：evalWorld 8 + realWorld 4；净增 12 项，63→75）；**96 MB 收敛（Range 约 150–165 次 / Worker 约 148–163×206 / 0 回退 / wire 约 15.3–15.5 MB / 主线程 0 ms / evictions 约 9–15，pinned 精确值以 report 为准）**；**32 MB 仅预算感知 LOD 开启时收敛（64×206 / 7,917,191 B / 0 淘汰；baseline 与 admission-only 对照均不收敛）**；**36 MB 预算 LOD 收敛（Range 约 65–70 / wire 约 8.2–8.4 MB / 0 淘汰）**；同相机静止帧**强差异比例 2.0424% / 1.7425%（总差异 10.9472% / 10.6565%，meanAbsDiff 1.0794 / 0.94）**；逐次精确值以 pinned report 为准，相机 `viewProjection`/哈希与 PNG 像素哈希见 pinned `report.json` 与 [benchmarks/1059e-streaming-phasee-browser.json](./benchmarks/1059e-streaming-phasee-browser.json) 稳定摘要（docs 与 JSON 区间口径一致）。

### 9.4.3 测试、命令与证据（Phase E 历史快照：最终 clean head 75/75 PASS；当前见 §9.7）

- **新增测试**：`packages/virtual-mesh/test/streamingPhaseE.spec.ts` 5 条：① `resolveRangeGapPolicy` 低/中/高 RTT 档位、显式覆盖与静态默认；② `planWorldSliceSpans` 去重/优先级/跨 slice 合并 gap 统计/跨资产独立 span/`maxSlices` 拆分/按资产策略覆盖；③ `slice-source` 低 RTT 不桥接间隙 vs 高 RTT 桥接并缓存间隙 slice（后续 0 Range 命中、`bridgedCacheHits`）；④ `world.fetchDecodePages` 缺失页去重 + 跨 slice 合并 span（真实 Range 服务器 + 假 Worker 执行 `startDecodeWorker` 运行时，Worker 内 fetch 2×206/0 回退、主线程 0 ms、页载荷 bit-exact、二次全缓存 0 Range）+ 统计字段；⑤ Worker fetch 失败回退主线程拉取（保留回退，跨 slice 合并仍 bit-exact）。**P3 稳定性加固**：World 测试前置断言 `world.assets.size=2`/`assetErrors=0`，并把墙钟 RTT 档位断言从固定 `h2-parallel` 改为合法档位（`h2-parallel|merge`）且 `rangeMaxGapBytes≥64`（慢机/全量并行时 RTT 跨 28 ms 合法切档不再误报；跨 slice 合并/去重计数为确定性逻辑）；单跑与全量复跑稳定。
- **命令**：
  ```bash
  npx vitest run packages/virtual-mesh
  node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasee \
       --large-asset <citadel_1024.vgc> \
       --eval-world <world_eval.vwp1> --eval-real-world <world_real_eval.vwp1> \
       --report-json tmp/vm-streaming-phasee/report.json
  ```
- **检查计数口径（P3 统一）**：`verify-virtual-mesh-streaming-phasec.mjs` 检查净增 **12** 项（`evalWorld` 8 + `realWorld` 4；Phase D 63 → 当前 75，无删除/替换）；本文档/PR/changelog 的「新增 15 项」为旧误写，已统一为「净增 12 项（共 75；新增 evalWorld 8 + realWorld 4）」。
- **截图（headless Playwright，不提交仓库；输出 `tmp/vm-streaming-phasee/`）**：新增 6 张 `1059e-world-eval-shared-{hud,static}.png`、`1059e-world-eval-unshared-{hud,static}.png`、`1059e-world-real-2k-{hud,static}.png`（1440×840；静态帧隐藏 HUD/诊断/状态浮层，相机 `viewProjection` 哈希记录在 report）；证据副本上传 `pr-screenshots` 分支 `1059e/`（commit-pinned raw 链接见 PR 正文）。**证据目录清单口径（P3 校正）**：作者清单合计 **23 文件（约 7.7 MB；`report.json`/`run.log` 逐次字节略有变化，精确字节数以 PR 正文/pinned 证据 commit 为准）** = 6 张新增 Phase E PNG + 15 张 Phase C/D 回归 PNG（= 21 PNG）+ `report.json` + `run.log`；其中 6 张新增 Phase E PNG + `report.json` + `run.log` 核心 pinned 文件逐项核验，15 张回归 PNG 为更早提交沿用/按次更新（作者清单合计，非独立逐一核验全部 23 文件）；检查时间与证据 commit 见 PR 正文。

### 9.4.4 AC 更新（Phase E 历史快照；#1059 仍 OPEN；当前 AC/剩余见 §9.7.3（量化见 §9.7.2））

| AC（issue #1059） | Phase E 更新证据 | 状态 |
|---|---|---|
| 多模型/超大场景可在显存预算内稳定浏览，加载时延与页命中率有量化记录 | 世界多 slice 评估包 4 runtime 收敛 / 0 error / 主线程解码 0 ms；真实 2K PBR 世界包 2 runtime 收敛 / 贴图 4×206；10M+ 96/32/36 MB 回归通过；**Phase E2 历史快照：评估包解码流去重省 1,220,608 B（used/upload 同额 10.34%）+ GPU 回读 0 mismatch / 画质 0 px（§9.5）**；**Phase F 已实现四流（vertexPos/vertexNormal/indices/payload）跨变换实例 GPU 共享（§9.6：usedBytes 省 3,937,280 B / 28.78%、uploadBytes 省 3,937,280 B / 28.81%，真实 GPU 回读 0 mismatch，去重开关 0 px，流式 vs 静态同相机强差异 0.2698%）** | **Phase F 已实现四流跨变换实例共享（原 `vertexPos/vertexNormal` 未做项已闭合）**；仍部分达成/未闭合：更深 GPU 虚拟地址/多级页表/显存回收查询、大世界跨资产引导前缀桥接/缓存复用、旋转/非均匀缩放实例变换（#1059 carry-over） |
| Range 请求、Worker 解码、页池淘汰与反馈闭环有可重复 demo 与测试 | **Phase E2 已把浏览器世界运行时接入 `world.fetchDecodePages`/`planWorldSliceSpans`（§9.5：`worldPlanCalls=6 / worldPlannedSpans=16 / worldMergedSpans=10（55 slice）/ worldDedupedPages=39`；A/B 省 6×206 / 422,257 B / 17.88%；同资产共享省 8×206 / 514,491 B / 20.96%；`world_demo` 资产引导合并 8×206 省 5 次；全部 0 error、静态帧同 sha）**；Worker 16×206/0 回退/主线程 0 ms；真实 2K PBR 世界贴图 4×206 | **Phase E2 机制已接入 + #1105 补齐**：低延迟评估包未触发跨资产 slice 合并（间隙含引导前缀，单测显式覆盖）；已完成：世界贴图 Worker 解码、全通道 BC 直传世界贴图（#1105 合入）；剩余：AVIF 直存 VWP1/AVIF→BC 等 |
| 与原型最小闭环无缝切换，非流式静态加载路径保留为回退 | Worker fetch 失败回退主线程单测 + 既有回退路径回归通过；WorldDemo `?shareAssets=0` 保留旧每实例副本路径 | **条件达成** |

## 9.5 #1059 Phase E2（世界运行时接入世界级 planner / 跨资产 span / 资产引导合并 / 解码流 GPU 去重）（Phase E2 历史快照，2026-12-18；当前口径见 §9.7 Phase F-A）

> **历史快照说明**：本节为 Phase E2 交付时口径（81/81 项、当时 indices/payload 去重省 1,220,608 B / 10.34%、`vertexPos/vertexNormal` 按实例独立）；**当前口径以 §9.7 Phase F-A 为准（Phase F 基线见 §9.6：2026-12-22，78/78 PASS，四流共享省 used 3,937,280 B / 28.78%、upload 3,937,280 B / 28.81%）为准**，其中 `vertexPos/vertexNormal` 已由 Phase F 纳入共享。

### 9.5.1 能力与实现

| 能力 | 实现位置 | 要点与默认值 |
|---|---|---|
| 世界运行时接入世界级 planner（最核心） | `streaming/world-page-scheduler.ts`（新增）、`streaming/streaming-controller.ts`、`streaming/streaming-loader.ts`、`streaming/world-streaming.ts`、`logic/VirtualMeshStreamingSetup.ts`、`data/VirtualMeshStreaming.ts`、`VirtualMeshWorldDemo.ts` | `createWorldPageFetchScheduler(world, { batchWindowMs: 4 })`：同一批窗口内各 runtime 的页请求合并为一次 `world.fetchDecodePages(requests)`（跨实例/跨资产同批去重、走 `planWorldSliceSpans`）；结果按资产/页路由回请求方，同批同资产的 slice/decode 统计只归属首个请求方避免重复计数；调度器统计 `batches/requests/maxBatchSeen/errors/pagesReturned/worldPlanCalls/...`。控制器选项 `fetchDecodePages`（缺省 `asset.fetchDecodePages`），流式选项 `VirtualMeshStreamingOptions.fetchDecodePages`，Setup 透传并输出 `pageFetcher: 'world' | 'asset'`。WorldDemo 默认 `?worldPlanner=0` 可回退控制器直调资产；`waitStreamingConverged` 并发驱动全部 runtime 使同批请求进入世界级调度器；`world.stats()` 的 `worldPlanCalls/worldPlannedSpans/worldMergedSpans/worldDedupedPages/worldRequestedPages` 在浏览器运行时 >0。 |
| 跨资产单 span 合并 + 缺口规划 | `streaming/range-gap-planner.ts`、`streaming/world-streaming.ts`、`streaming/streaming-loader.ts` | `planWorldSliceSpans({ crossAssetMerge })` 增加 `segments`（每段 assetId/sliceIndex/字节段/页）、`assetIds/crossAsset`；相邻/近邻的不同资产 span 在 `crossAssetMaxGapBytes`（缺省取相邻资产策略 maxGap 较小值）、`crossAssetMaxSlices/MaxBytes` 内合并为单 span，`WorldSliceSpanPlan` 新增 `crossAssetSpans/crossAssetSlices`；`world.fetchDecodePages` 对跨资产 span 用主线程 Range 一次取回整段字节，按资产段切分后经 `asset.fetchDecodePages({ prefetchedSlices })` 在各资产 Worker 解码（主线程只搬运不解码，`mainThreadDecodeMs=0`），命中预取时跳过 Range/Worker fetch（`prefetchedSlices/prefetchedBytes`）；低层 `crossAssetMerge` 默认开启，回退 `crossAssetMerge:false` 保持按资产独立 span。**边界**：VWP1 资产间字节间隙包含下一资产引导前缀（评估包 `small_16` 约 9.31 KiB（9,537 B，约 9.5 KB）），低延迟默认 gap≤64 B 不触发跨资产 slice 合并（浏览器评估 `worldCrossAssetSpans=0`）；显式 gap/RTT 高档位或紧邻资产由单测覆盖（一次跨资产 Range + 各资产 Worker 解码 bit-exact）。 |
| 资产引导合并（小世界） | `streaming/world-streaming.ts`、`VirtualMeshWorldDemo.ts` | `OpenVwp1StreamingOptions.bootstrapMergeMaxBytes`（低层默认 0 关闭以保持既有逐资产引导语义/单测；WorldDemo 显式 64 KiB、`?bootstrapMerge=0` 回退）：目标资产总字节与资产区跨度 ≤ 上限时一次 Range 取回资产区，各资产打开直接从预取字节切 header+引导前缀（不再逐资产发 header/rest 2 次 Range）；大世界超限自动回退逐资产引导；统计 `assetBootstrapMergedAssets/assetBootstrapMergedRangeRequests/assetBootstrapMergedBytes/assetBootstrapMergeSavedRequests`。 |
| 同资产不同变换实例 GPU 解码流去重 | `GPU/shared-gpu-page-pool.ts`（含适配器）、`logic/VirtualMeshStreamingSetup.ts`、`VirtualMeshWorldDemo.ts` | `SharedGpuPagePoolOptions.dedupeDecodedStreams`（默认 false；WorldDemo 启用、`?dedupeDecoded=0` 回退）+ `SharedGpuAdapterOptions.shareKeyPrefix` / `VirtualMeshStreamingOptions.sharedGpuDecodedShareKey`（WorldDemo 传 `inst.assetId`）：同 `assetId#pageId` 的 indices 与 payload 与实例变换无关，后续 owner 复用已分配块（布局 `sharedIndices/sharedPayload`、同 `indexBlockStart/indexBaseWord/payloadBlockStart`，不重复占显存/不上传，`vertexPos/vertexNormal` 仍按实例独立——**Phase E2 当时口径；Phase F 已扩展为 vertexPos/vertexNormal/indices/payload 四流共享，见 §9.6**）；共享块引用计数在最后一个引用淘汰/释放时归还 arena；统计 `sharedStreamPages/sharedStreamHits/sharedStreamBlocksSaved/sharedStreamBytesSaved/sharedStreamActiveKeys`。`planAndEvict/installPage` 计入共享需求与伙伴淘汰重解析；GPU 无关（Node）与真实设备回读校验同时覆盖。 |
| 真实素材/BC 流式衔接保持 | `world-streaming.ts`、`VirtualMeshWorldDemo.ts` | 与 #1105 的 AVIF/BC 离线转码/Worker 贴图解码分区不重复；本批保持 VWP1 贴图 VTC1 4×206 并行 Range + 主线程几何解码 0 ms，世界贴图默认 Worker 解码（#1105 合入；`?texdec=main` 可回退）、全通道 BC 直传已接入；本地真实 2K PBR（DamagedHelmet CC-BY-4.0）世界包复测通过（不入库）；剩余 AVIF 直存 VWP1/AVIF→BC 等。 |

### 9.5.2 量化与验收（win32/x64 · Node v22.24.0 · headless Chrome 159.0.8154.60 · adapter nvidia/ampere · 单机单次）

- **环境与本地评估包**：`world_eval.vwp1` 5,975,936 B / sha256 `b90f51ad…`（本地重建，组成与 Phase E 相同：`citadel_128`×2 不同变换实例 + `citadel_256` + `small_16` + 4×128² VTC1，3 资产/4 实例，64 MB 预算；不入库）；`world_real_eval.vwp1` 15,963,520 B / sha256 `4c994539…`（`citadel_128` + `small_16` + DamagedHelmet 2K 四通道 VTC1 14,680,320 B，CC-BY-4.0 仅本地）；`citadel_1024.vgc` 62,818,296 B / sha256 `d003add9…` 本地临时复制测后删除、不入库。与 Phase E 旧本地包字节差来自 manifest 命名/描述（-576 B / -448 B），同条件对比均在同一新包内 A/B。
- **WorldDemo 默认（`world_demo.vwp1`，3 资产/3 运行时，8 MB）**：网络 **8×206**（资产引导合并 3 资产→1 次 Range 28,933 B，省 5 次请求，`bootstrapSavedRequests=5`；**13×206 为 Phase E 历史归档基线，非本 head 同轮 A/B**）；世界级 planner 调用 4 次 / span 1 / 请求页 2（小资产多为根页，无合并/去重收益，如实记录）；3 runtime 收敛、0 error、GPU 内容逐字节 0 mismatch、独立 arena 回退像素一致。
- **世界评估包 A/B（同一相机/世界，4/4 runtime 收敛、0 error、主线程解码 0 ms）**：
  - 世界级 planner 默认：网络 **28×206 / 1,939,755 B**；`worldPlanCalls=6`、`worldPlannedSpans=16`、`worldMergedSpans=10`（`worldMergedSlices=55`）、`worldDedupedPages=39`、`worldRequestedPages=151`（`worldRequestedSlices=61`）；调度器 6 批 / 24 请求 / 最大批 13；Worker fetch 16×206 / 1,546,961 B / 0 回退；gap planner（RTT 3.0 ms、低延迟 `h2-parallel`、maxGap 64 B / maxBytes 196,608 B）；`bridgedSlices=0`（本场景未命中）；共享 GPU 池 owners=4 / 驻留 194 页 / 0 淘汰。
  - `?worldPlanner=0` 回退（控制器直调 `asset.fetchDecodePages`）：网络 **34×206 / 2,362,012 B**、世界级调用数为 0（回退路径符合预期）、`pageFetcher='asset'`，4/4 收敛、0 error、`worldStatsReconciliation.matchesNetwork=true`；相对默认省 **6 次 Range / 422,257 B / 17.88%**（网络 A/B 口径）。
  - 同资产多实例共享回退（`?shareAssets=0`）：网络 **36×206 / 2,454,246 B**，共享 28 次 → 省 **8 次 / 514,491 B / 20.96%**；共享/副本静态帧强差异 **0 px**、同相机 `viewProjection` 哈希 `afcd4dd7…`。
  - 画质一致性：shared / unshared / planner-off / dedupe-off 静态帧像素 sha256 均为 `4bf7dac6fb0a…`（285,939 px / 23.64%，1440×840），两两强差异 0 px。
- **GPU 解码流去重 A/B（`?dedupeDecoded=0` 对照，同一评估包/相机）**：共享 GPU 池 usedBytes **10,584,064 B**（默认）vs **11,804,672 B**（去重关闭）→ 省 **1,220,608 B / 10.34%**；uploadBytes **10,570,752 B** vs **11,791,360 B** → 省 **1,220,608 B**；`sharedStreamPages/Hits=40`、`sharedStreamBlocksSaved=298`、`sharedStreamBytesSaved=1,220,608 B`；`citadel_128#0/#1` 根页布局共用 `indexBlockStart=1 / payloadBlockStart=1`（第二个实例 `sharedIndices/sharedPayload=true`、`byteSize` 15,360 vs 31,744）而 `vertexBlockStart` 分别为 1/4；两 owner 真实 GPU 回读内容校验 `mismatches=0`（vertexPos/vertexNormal/indices/payload 全 0）；去重关闭时 `sharedStreamPages=0`；静态帧强差异 **0 px**。
- **真实 2K PBR 世界包**：16×206 / 15,316,032 B；世界贴图 4×206 / 14,680,320 B / 峰值并发 4 / `textureLoadMs` 合并 #1105 后世界贴图默认 Worker 解码约 0.2–0.5 s 量级（不同 run：合并前主线程路径 clean-head 529.2 ms（781ff903a）/ 合并后首次 clean-head 241.2 ms（a663c0291）/ 上一最终 head pinned 253.6 ms（4c697d6a5）；本次最终 head 逐次精确值以 pinned report 为准）；Worker fetch 6×206 / 535,175 B / 0 回退；主线程几何解码 0 ms；2/2 收敛、0 error；静态帧 554,592 px（45.85%）。
- **10M+ `citadel_1024` 回归（同条件）**：96 MB 收敛（首收敛约 1.8–1.9 s、Range 161–163×206 / Worker 159–161×206 / 0 回退 / wire 约 15.47–15.55 MB / 合并 64 span 388 slice / evictions 约 9–15（逐次以 pinned report 为准）/ 主线程 0 ms）；32 MB 仅 budgetLod on 收敛 64×206 / 7,917,191 B / 0 淘汰（第 1.33–1.55 s）；36 MB 预算 LOD 收敛约 68–70×206 / 约 8.23–8.27 MB / 0 淘汰；画质 32/36 vs 96 MB 强差异 2.0424% / 1.7425%（总差异 10.9472% / 10.6565%，meanAbsDiff 1.0794 / 0.94），相机哈希 `f6d5859d…` 三档一致。
- **验收检查（Phase E2 历史快照，非当前口径）**：`verify-virtual-mesh-streaming-phasec.mjs` **81/81 PASS**（75→81，净增 6 项无删除/替换：`worldShared.worldPlannerRuntime`、`worldShared.assetBootstrapMerge`、`evalWorld.worldPlannerRuntime`、`evalWorld.worldPlannerFallback`、`evalWorld.worldPlannerRuntimeCompare`、`evalWorld.gpuDecodedDedupe`；当时含 realWorld；当前 Phase F 最终口径见 §9.6：78/78 PASS）；截图 1059e/1059f 新增 `1059e-world-eval-shared/unshared-{hud,static}.png`、`1059f-world-eval-planner-off-{hud,static}.png`、`1059f-world-eval-dedupe-off-{hud,static}.png`（headless Playwright，不提交仓库；证据副本 pinned `pr-screenshots`）。

### 9.5.3 测试、命令与证据

- **新增测试**：`packages/virtual-mesh/test/streamingPhaseE2.spec.ts` 5 条：① `planWorldSliceSpans` 跨资产 span 合并（`segments/assetIds/crossAsset`、gap、关闭回退、超 gap/超字节不合并）；② `world.fetchDecodePages` 跨资产 span 一次 Range + 各资产 Worker 解码（`prefetchedSlices`、主线程 0 ms、bit-exact、关闭跨资产合并对照 2 次 Worker fetch、资产引导合并统计）；③ `createWorldPageFetchScheduler` 同批跨实例/跨资产合并为一次世界调用（去重页、跨资产 span、统计归属、二次全缓存 0 Range）；④ 控制器注入 `fetchDecodePages` 世界调度器接管（`worldPlanCalls>0`、收敛、bit-exact）；⑤ 共享 GPU 解码流去重（同 shareKey 跨 owner 复用 indices/payload 块与偏移、vertex 独立、关闭对照分配不同块、used/upload 字节下降、共享块读取一致、单 owner 淘汰保留共享块/最后引用释放）。
- **命令（Phase E2 历史快照，非当前计数；当前计数见 §9.7.2）**：`npx vitest run packages/virtual-mesh`；`node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasee2-final --large-asset <citadel_1024.vgc> --eval-world <world_eval.vwp1> --eval-real-world <world_real_eval.vwp1> --report-json tmp/vm-streaming-phasee2-final/report.json`（示例输出路径；逐次精确值以 pinned report 为准）。Phase E2 当时计数（历史）：`virtual-mesh` 51 文件（47 passed + 4 skipped）/ 374 passed + 4 skipped（378）；全仓 493 文件（489 passed + 4 skipped）/ 5,259 passed + 5 skipped（5,264）；当前合并后计数统一见 §9.7.2（§9.6.3 仅为 Phase F 历史快照）。
- **稳定摘要**：[benchmarks/1059f-streaming-world-planner-browser.json](./benchmarks/1059f-streaming-world-planner-browser.json)（格式 `f3d-vm-streaming-e2-summary/1`，跨运行稳定字段（大场景区间口径）+ 81/81 检查摘要；逐次精确值/耗时/相机/像素哈希以 pinned `report.json` 为准）。

### 9.5.4 AC 更新（Phase E2 历史快照；#1059/#1060 仍 OPEN；当前 AC/剩余见 §9.7.3（量化见 §9.7.2））

| AC（issue #1059） | Phase E2 证据 | 状态 |
|---|---|---|
| 多模型/超大场景在显存预算内稳定浏览 + 量化 | 世界评估包 4 runtime 收敛 / 0 error / 主线程 0 ms；共享 GPU 池解码流去重省 1,220,608 B（used/upload 均同额，10.34%）且真实 GPU 内容 0 mismatch、画质 0 px；10M+ 96/32/36 MB 回归通过；真实 2K PBR 世界包 2 runtime 收敛 | **Phase E2 历史快照（当时部分达成/未闭合）**：当时 `vertexPos/vertexNormal` 跨变换实例共享（需 shader 侧实例变换分离）未做；**该项已由 Phase F 四流共享闭合（§9.6.4）**，当前剩余：更深 GPU 虚拟地址/多级页表/显存回收查询、大世界跨资产桥接/引导缓存复用、旋转/非均匀缩放实例变换、跨 GPU/移动端矩阵 |
| Range 请求、Worker 解码、页池淘汰与反馈闭环可重复 demo 与测试 | （Phase E2 历史快照）**浏览器世界运行时已接入 `world.fetchDecodePages`/`planWorldSliceSpans`**：评估包 `worldPlanCalls=6 / plannedSpans=16 / mergedSpans=10(55 slice) / dedupedPages=39 / requestedPages=151`，A/B 省 6×206 / 422,257 B（17.88%）；资产引导合并 3 资产→1 Range 省 5 次（`world_demo` 8×206）；跨资产 span + Worker 解码/lazy fallback 单测覆盖；回退（`?worldPlanner=0` / `?bootstrapMerge=0` / `?dedupeDecoded=0` / `?shareAssets=0`）均验证 0 error + 画面一致 | **Phase E2 机制条件达成 + #1105 补齐**（历史）；当前 Phase F 口径见 §9.6.4（78/78 PASS、四流共享、评估包 29×206 / 2,042,750 B）；低延迟 VWP1 资产间间隙含引导前缀（约 9.31 KiB（9,537 B，约 9.5 KB）> 64 B）故评估包未触发跨资产 slice 合并（`worldCrossAssetSpans=0`，单测显式覆盖）；已完成：世界贴图 Worker 解码、全通道 BC 直传世界贴图（#1105 合入）；剩余：AVIF 直存 VWP1/AVIF→BC 等 |
| 与原型最小闭环无缝切换、静态路径回退 | 新增 `?worldPlanner=0`（4/4 收敛、0 error、`worldStatsReconciliation.matchesNetwork=true`）、`?bootstrapMerge=0`、`?dedupeDecoded=0`（均 0 error、静态帧同像素 sha）与既有 `?shareAssets=0`/`?rangeGap=0`/`?workerFetch=0`/`?sharedGpu=0`/`?texConcurrency=1` 全部回归通过（81/81） | **条件达成** |

## 9.6 #1059 跨变换实例共享 Phase F（着色器侧实例变换 + 四流 GPU 共享）

### 9.6.1 能力与实现

| 能力 | 实现位置 | 要点与默认值 |
|---|---|---|
| 着色器侧实例变换（平移+均匀缩放） | `shaders/tsl/{material,pbr,shadow,visibility,triCull}.ts`、`quality/{scale-constants,shadow,shared-shadow,tri-cull}.ts`、`logic/VirtualMeshRuntime.ts`、`logic/VirtualMeshStreamingSetup.ts` | `resolveInstanceTransformVec4` 把流式 `instanceTransform` 归一化为 `[tx,ty,tz,scale]`（非法/缺省回退 `[0,0,0,1]`），经 `vmRenderUniforms`/`vmShadowUniforms`/`vmTriCullUniforms`/`vmVisResolveUniforms` 的 `instanceTransform: vec4` 传入；着色器统一按 `worldPos = localPos * (modelScale * instanceScale) + translation` 还原（render/PBR 顶点、阴影深度、Visibility depth/vis/resolve、逐三角形剔除 compute）；法线在均匀缩放下方向不变；`StreamingSetup` 的解包上传不再烘焙顶点位置，仅簇球/误差仍按实例变换（CPU 兜底选层/LOD 不变）。静态/无实例变换路径 `instanceTransform=[0,0,0,1]` 与原 `modelScale` 行为逐公式兼容。 |
| 四流 GPU 共享（vertexPos/vertexNormal/indices/payload） | `GPU/shared-gpu-page-pool.ts`（含适配器）、`logic/VirtualMeshStreamingSetup.ts`、`data/VirtualMeshStreaming.ts`、`VirtualMeshWorldDemo.ts` | 顶点流改为资产局部坐标后与实例变换无关：`dedupeDecodedStreams` + `sharedGpuDecodedShareKey` 下同 `assetId#pageId` 的后续 owner 同时复用四条流块（布局 `sharedVertices/sharedIndices/sharedPayload`、`vertexBlockStart/vertBase/vertexPosByteOffset/vertexNormalByteOffset` 与首实例一致，`byteSize` 仅计未复用流）；`planAndEvict` 对可共享页不预留任何流容量；共享块引用计数在最后一个引用淘汰/释放时统一按共享记录归还 arena；统计新增 `sharedStreamVertexBlocksSaved/sharedStreamVertexBytesSaved`（idx+payload 仍用 `sharedStreamBlocksSaved/sharedStreamBytesSaved`）；`StreamingSetup` 上传时跳过 `sharedVertices/sharedIndices/sharedPayload` 写入与 `arenaUploadBytes` 统计；`?dedupeDecoded=0` 完全回退为各实例独立四流。 |
| 验证/调试与回退 | `VirtualMeshWorldDemo.ts`、`scripts/verify-virtual-mesh-streaming-phasec.mjs` | `verifySharedGpuPageContent` 期望改为离线解码+解包原始字节并返回 `storedAssetLocal=true` / `instanceTransform`（同资产不同变换两实例期望字节一致，真实 GPU 回读逐字节校验共享块）；HUD 显示 idx+payload 与顶点流两项节省；验收脚本加强 `evalWorld.gpuDecodedDedupe`（四流布局/共享标记/顶点流节省/0 mismatch/0 px）并新增 `evalWorld.shaderTransformMatchesStatic`（流式 vs 静态整包同相机画面对照）。 |

### 9.6.2 量化与验收（win32/x64 · Node v22.24.0 · headless Chrome 159.0.8154.60 · adapter nvidia/ampere · 单机单次）

- **环境与本地评估包**：`world_eval.vwp1` 5,976,448 B / sha256 `3c142f16…`（本批本地重建：`citadel_128`×2 不同变换实例 + `citadel_256` + `small_16` + 4×128² VTC1，3 资产/4 实例，64 MB 预算；不入库、测后删除）；`citadel_1024.vgc` 62,818,296 B / sha256 `d003add9…` 本地临时复制、不入库。
- **四流 GPU 共享 A/B（`?dedupeDecoded=0` 对照，同一评估包/相机）**：共享 GPU 池 usedBytes **9,741,312 B**（默认）vs **13,678,592 B**（去重关闭）→ **usedBytes 口径省 3,937,280 B / 28.78%**；uploadBytes **9,728,000 B** vs **13,665,280 B** → **uploadBytes 口径同样省 3,937,280 B / 28.81%**；`sharedStreamPages/Hits=63`、`sharedStreamBlocksSaved=470`（idx+payload 1,925,120 B）+ `sharedStreamVertexBlocksSaved=393`（vertexPos+vertexNormal 2,012,160 B）；`citadel_128#0/#1` 根页布局共用 `vertexBlockStart=1 / vertBase=256 / indexBlockStart=1 / payloadBlockStart=1`（第二实例 `sharedVertices/sharedIndices/sharedPayload=true`、`byteSize=0`）；两 owner 真实 GPU 回读内容 `mismatches=0`（vertexPos 10,224 B / vertexNormal 2,556 B / indices 5,340 B / payload 7,272 B 均 0）；去重关闭时 `sharedStreamPages=0`；去重开关静态帧强差异 **0 px**。
- **着色器实例变换正确性（流式 vs 静态整包同世界/同相机）**：流式（着色器 `instanceTransform` + 四流共享）vs 静态整包（`transformLoadedVirtualMeshAsset` CPU 烘焙实例变换）相机 `viewProjection` 哈希一致 `afcd4dd7…`；静态帧强差异 **3,264 px / 0.2698%**（meanAbsDiff 0.3986，画面非背景 215,066 px / 17.78% vs 214,506 px / 17.73%），与历史 Phase B 流式 vs 静态 0.266% 同量级（边缘/抗锯齿差异），检查阈值 ≤ 0.5%；0 error；`world_demo` 基础流式场景（8×206、3 runtime 收敛）GPU 内容逐字节 0 mismatch（`storedAssetLocal=true`）、共享/独立 arena 渲染 0 px。
- **世界级流式回归（同一评估包）**：4/4 runtime 收敛、0 error、主线程解码 0 ms；网络 **29×206 / 2,042,750 B**；`worldPlanCalls=7 / worldPlannedSpans=17 / worldMergedSpans=11（57 slice）/ worldDedupedPages=62 / worldRequestedPages=153`；Worker fetch 17×206 / 1,649,448 B / 0 回退；`?worldPlanner=0` 回退 38×206 / 2,698,554 B（省 9 次 / 655,804 B / 24.30%）；`?shareAssets=0` 回退 38×206 / 2,791,352 B（省 9 次 / 748,602 B / 26.82%）；共享/副本/规划器关闭/去重关闭静态帧同像素 sha `6d33a36f…`（215,066 px / 17.78%）。
- **10M+ `citadel_1024` 回归（`--large-asset`，同条件）**：96 MB 默认自适应 ring 收敛 **2,394.1 ms**（需求 716 / 驻留 1,396/1,396、0 error）；32 MB 压力基线（`budgetLod=0`、`admission=0`）如实未收敛（淘汰 10,455 / 安装 10,920 / Range 2,361×206 / 123,326,110 B / deferred 8,906 / 覆盖 0.359）；32 MB 准入-only（`budgetLod=0`、`admission=1`）如实未收敛但 churn 大降（淘汰 40（−99.62%）/ Range 143 / 11,409,098 B（−93.94%）/ 需求 1,291 > 465 槽）；32 MB 预算感知 LOD 收敛 **2,815.5 ms**（阈值倍率 3.485× / 需求 291 / 驻留 448 ≤ 465 / 0 淘汰 / Range 63 / 7,917,232 B / Worker 61×206 / 合并 29 span 144 slice / 主线程 0 ms）；36 MB 预算感知 LOD 收敛 **2,534.3 ms**（阈值倍率 3.142× / 需求 328 / 驻留 500/523 / 0 淘汰 / Range 68 / 8,233,993 B / Worker 66×206 / 合并 32 span 154 slice）；画质 32/36 vs 96 MB 静止帧强差异 **2.0424% / 1.7425%**（18,823 / 16,059 px，meanAbsDiff 1.0794 / 0.94，相机哈希 `f6d5859d…` 三档一致）；真实 2K PBR 评估包（DamagedHelmet CC-BY-4.0 本地）本批未重建/未运行（`evalRealWorld` 3 项如实跳过）。
- **验收检查**：运行时/测试树 head `daf8164d8…` 运行 `node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasef-final --large-asset <citadel_1024.vgc> --eval-world <world_eval.vwp1> --report-json tmp/vm-streaming-phasef-final/report.json` → **78/78 PASS**（含 10M+ 与 evalWorld；`evalRealWorld` 未运行故较 Phase E2 81 项少 3 项；`--eval-world` 单独运行为 33/33 PASS；本批新增 1 项 `evalWorld.shaderTransformMatchesStatic`，加强 `evalWorld.gpuDecodedDedupe`）。
- **证据绑定（P3-2）**：pinned report `report.json` 的 `meta.gitHead=daf8164d8f038527fa387701e188f1ef4d8b16bf`、`workingTreeDirty=false`；原最终 head `7626932deb5a5a74a1d02b80fa9126624015aa9b` 相对 `daf8164d8` 仅 7 个 `docs/`+`docs/benchmarks/` 文件变化（运行时与测试树一致），本轮审核文档修复提交相对 `daf8164d8` 同样仅 `docs/`/`docs/benchmarks/` 变化（运行时与测试树不变；`git diff --name-only daf8164d8..HEAD` 可复核）。
- **内存释放口径（P2-1）**：`leakRelease` 快照只证明**共享池自有资源已释放**（`residentPages=0`、`owners=0`、`usedBytes=13,312 B` 仅剩哑页块）；设备侧剩余约 25.5 MB（`bufferMemory 27,754,876→25,497,980 B`）由引擎 View 管线/绑定组缓存持有；**整机无泄漏未由本次单次快照证明**。
- **性能口径（P3-4）**：以上 10M+ 回归仅证明**流式收敛、驱逐与资源节省回归通过**（收敛耗时、`evictions`、wire/Range 与显存节省为本机单次口径），不外推“整体渲染性能无回退”（未做同机/跨机渲染帧时间或 GPU timestamp 对比基准）。

### 9.6.3 测试、命令与证据（Phase F 历史快照，非当前计数；当前口径见 §9.7）

- **新增/更新测试**：`packages/virtual-mesh/test/crossTransformSharing.spec.ts` 4 条：① `resolveInstanceTransformVec4` 缺省/非法回退与合法透传；② `buildShadowUniformValues`/`buildSharedShadowUniformValues`/`buildTriCullUniformValues` 的 `instanceTransform` 缺省/显式输出（AABB/相机不因 uniform 再变）；③ render/shadow/triCull/visibility WGSL 均含 `instanceTransform` 平移+缩放与 uniform struct 字段；④ 逐三角形剔除 CPU 参考与着色器同公式（实例平移/缩放 == 烘焙进顶点）；`streamingPhaseE2.spec.ts` 共享池去重用例更新为四流复用（`sharedVertices`、顶点块偏移/内容一致、`planAndEvict` 共享不预留、顶点流节省统计、单 owner/最后引用淘汰释放）。`shaders.spec.ts`/`qualityPhaseB.spec.ts` 既有断言全部保持通过。
- **命令**：`npx vitest run packages/virtual-mesh`；`node scripts/verify-virtual-mesh-streaming-phasec.mjs --eval-world <world_eval.vwp1> --report-json <report.json>`（`--large-asset <citadel_1024.vgc>` 可加 10M+ 回归）。
- **计数（Phase F 历史快照，2026-12-22 当批；当前计数统一见 §9.7.2）**：Phase F 当批 `virtual-mesh` **52 文件（48 passed + 4 skipped 基准）/ 378 passed + 4 skipped（382）**；全仓 **495 文件（491 passed + 4 skipped）/ 5,270 passed + 5 skipped（5,275）**（排除 EBUSY 无关 `gateExitCodesRoster.spec.ts` 为 494 文件（490 passed + 4 skipped）/ 5,245 passed + 5 skipped，该 spec 单独 1 文件/25 条通过）；覆盖率 `virtual-mesh` 行 84.6 / 语句 82.9 / 分支 76.4 / 函数 88.6（文件 76/81），全局 70.2 / 61.8 / 64.1 / 71.2；浏览器验收 **78/78 PASS**（`evalRealWorld` 未运行少 3 项）；`§9.4`/`§9.5` 中 51 文件/374+4 与 81/81 均为 Phase E/Phase E2 历史快照。
- **稳定摘要**：[benchmarks/1059g-streaming-cross-transform-browser.json](./benchmarks/1059g-streaming-cross-transform-browser.json)（格式 `f3d-vm-streaming-phasef-summary/1`；跨运行稳定字段 + 测试摘要；逐次精确值/耗时/像素哈希以 pinned `report.json` 为准）。

### 9.6.4 AC 更新（#1059 仍 OPEN）

| AC（issue #1059） | Phase F 更新证据 | 状态 |
|---|---|---|
| 多模型/超大场景在显存预算内稳定浏览 + 量化 | 同资产不同变换实例四流 GPU 共享：usedBytes 省 3,937,280 B / 28.78%、uploadBytes 省 3,937,280 B / 28.81%、`citadel_128` 第二实例根页 `byteSize=0`、真实 GPU 回读 0 mismatch、去重开关画面 0 px；着色器实例变换流式 vs 静态同相机强差异 0.2698% 且 0 error；评估包 4 runtime 收敛；10M+ 流式收敛、驱逐与资源节省回归通过（96 MB 收敛 2,394.1 ms、32 MB 预算 LOD 收敛 2,815.5 ms（0 淘汰 / 63×206 / 7.92 MB）、36 MB 收敛 2,534.3 ms（0 淘汰 / 68×206 / 8.23 MB）、32/36 vs 96 MB 强差异 2.0424%/1.7425%，pinned report 78/78；不外推整体渲染性能无回退） | **已补 `vertexPos/vertexNormal` 跨变换共享（原剩余核心项已闭合）**；**跨资产引导前缀请求级桥接已由 Phase F-A §9.7 实现（opt-in，默认关闭）**；仍剩更深 GPU 虚拟地址/多级页表/显存回收查询、跨 span 引导缓存持久复用、旋转/非均匀缩放实例变换、跨 GPU/移动端矩阵 |
| Range 请求、Worker 解码、页池淘汰与反馈闭环可重复 demo 与测试 | 评估包 29×206（全 206）/2,042,750 B、Worker 17×206 / 0 回退 / 主线程 0 ms；`?worldPlanner=0`（38×206）与 `?shareAssets=0`（38×206）及 `?dedupeDecoded=0` 回退全部 0 error + 同像素 sha；最终 clean head `--large-asset --eval-world` 78/78 PASS（含 10M+） | **Phase F 机制条件达成**；**Phase F-A §9.7 已交付请求级 opt-in 引导前缀桥接（默认关闭）；剩余为持久跨 span 缓存/大世界评估等未做**；剩余：AVIF 直存 VWP1/AVIF→BC |
| 与原型最小闭环无缝切换、静态路径回退 | 四流共享/着色器实例变换不改变静态路径（无 `instanceTransform` 时 `[0,0,0,1]` 恒等）；流式 vs 静态整包强差异 0.2698%；`?dedupeDecoded=0`/`?sharedGpu=0` 回退画面 0 px；既有 `verify` 基础场景（worldShared/worldIndependent/worldTextures）全部 PASS | **条件达成** |

## 9.7 #1059 Phase F-A（2026-12-22）：低延迟跨资产引导前缀桥接（opt-in）

> 状态：已实现 + 单测/量化；**默认关闭（opt-in，`WorldDemo ?bootstrapBridge=1`）**。这是对 §9.5/§9.6「低延迟下跨资产间隙含引导前缀未触发」的补充：当低 RTT 策略 `maxGapBytes=64` 下，相邻资产 span 的间隙完整覆盖下一资产**已打开并缓存的引导前缀（header+bootstrap）**时，允许合并为一次跨资产 Range（请求数 −1，wire 字节增加该引导前缀 + 对齐填充）。**不是跨 span 的引导缓存持久复用**（桥接请求仍重新传输 gap 字节）；更深 GPU 虚拟地址/多级页表、旋转/非均匀缩放实例变换仍留后续。

### 9.7.1 机制与 API

- `planWorldSliceSpans` 新增 `crossAssetGapBridge?(info: CrossAssetGapBridgeInfo): number`：只在 `gap > maxGapBytes` 且跨资产候选时调用；回调返回可额外接受的间隙字节（如引导前缀长度）；合并后 `WorldSliceSpan.bridgeGapBytes = 实际 gap`，`WorldSliceSpanPlan` 新增 `crossAssetBridgedSpans` / `crossAssetBridgedGapBytes`；回调缺失/返回 0 时规划结果与旧版完全一致。
- `openVwp1StreamingWorld` 新增 `crossAssetBootstrapBridge?: boolean`（**默认 false**）与 `openVwp1StreamingWorld` 统计 `worldCrossAssetBridgedSpans` / `worldCrossAssetBridgedGapBytes`；`fetchDecodePages` 结果同步返回 `crossAssetBridgedSpans` / `crossAssetBridgedGapBytes`。
- 世界流式回调判据：`toAssetId` 已打开（引导前缀已在内存）且 `gapStart <= bootstrap.worldByteOffset && gapEnd >= bootstrap.endInclusive`（gap 完整覆盖下一资产 bootstrap）；返回 `bootstrap.byteLength + 2 * VWP1_ALIGNMENT`（额外容忍资产/slice 两端各最多 63 B 的 64 B 对齐填充）。未请求的 A 资产 slice 数据仍受 `maxGapBytes` 约束，不会桥接大块未请求数据。
- `VirtualMeshWorldDemo`：`?bootstrapBridge=1` 开启（默认关闭，`?bootstrapBridge=0` 或省略均关闭）；`window.__vmWorld.getStreamingSnapshot().world.stats` 暴露 `worldCrossAssetBridgedSpans/GapBytes`。

### 9.7.2 量化验收（2026-12-22，本机 Node v22.24.0 / vitest；`packages/virtual-mesh/test/bootstrapBridgePhaseF.spec.ts`）

- 场景：双 `small_16` 资产 VWP1（pagesPerSlice=1，A/B 各 3 slice；低延迟显式 `rangeMergeGapBytes=64`、`rangeGapAdaptive=false`、`crossAssetMerge=true`、`bootstrapMergeMaxBytes=64 KiB`），`fetchDecodePages` 请求 A/B 全部页：
  - **关闭桥接（默认）**：`crossAssetSpans=0`、`worldCrossAssetBridgedSpans=0`、`rangeRequestsTotal=5`（世界前缀 2 + 资产引导合并 1 + 两资产独立 span 2）、`rangeBytesFetched=77,894 B`、全部 206 / 0 failed、6 页 bit-exact。
  - **开启桥接**：`crossAssetSpans=1`、`crossAssetSlices=6`、`crossAssetFetches=1`、`worldCrossAssetBridgedSpans=1`、`worldCrossAssetBridgedGapBytes=9,694 B`（= 下一资产引导前缀 9,601 B + 对齐填充 93 B）、`rangeRequestsTotal=4`（**−1 次 / −20%**）、`rangeBytesFetched=87,588 B`（**+9,694 B / ≈+12.45%（四舍五入；截断 12.44%）**，与 bridgedGapBytes 精确一致）、全部 206 / 0 failed、6 页 bit-exact。
- 规划器单测：低延迟 maxGap=64 下 gap=160（引导前缀 128 + padding 32）仅当回调允许 128 时合并并计入 `bridgeGapBytes=160`；`gap > maxGap + 前缀`、回调返回 0、gap 未完整覆盖前缀均不合并。
- 浏览器 A/B（Chrome 159 headless，1440×840，真实 WebGPU；临时评估包 `world_eval.vwp1` 5,976,448 B，3 资产/4 实例/4 贴图，不入库，far 视角）：`?bootstrapBridge=0` 与 `?bootstrapBridge=1` 均 **0 console/page/validation error**、截图 PNG 字节完全一致（sha256 `b7fbfef06111d6bd72560c647e03355e26b4ebca523551bd9b63852a3cfebe52`，200,940 B）→ 0 像素差异/无回归；该相机流式请求的 slice 未同时满足「覆盖完整下一资产引导前缀 + 其余 gap ≤ maxGap+对齐填充」，故两例 `worldCrossAssetSpans=0`（**桥接触发由上述单测覆盖，不虚报浏览器命中**）。证据：`ops/evidence/feng3d-vm-1059a-bootstrap-bridge/`（2 截图 + report.json；**辅助证据：head 前采集，未绑定最终 head/干净树；docs-only 修复未重跑浏览器；仅作 0 error/画面无回归辅助，桥接触发由单测覆盖**）。
- 计数（合并后实测，2026-12-22）：本轮 #1059 单独新增 1 文件 / 2 测试（`bootstrapBridgePhaseF.spec.ts`）；合并 #1060 Phase F-A（+1 文件/+6 测试）后总量为 `virtual-mesh` **54 文件（50 passed + 4 skipped 基准）/ 386 passed + 4 skipped（390）**；全仓 **497 文件（493 passed + 4 skipped）/ 5,278 passed + 5 skipped（5,283）**（含 `gateExitCodesRoster.spec.ts` 1 文件/25 条；排除该 spec 为 **496 文件（492 passed + 4 skipped）/ 5,253 passed + 5 skipped**）。

### 9.7.3 限制与剩余

- 默认关闭：低 RTT 下「省 1 请求 vs 多传 ≈9.5 KB」不总是净收益，需按链路/资产引导大小显式开启；本次只量化双 small_16 场景与未触发的浏览器 eval 场景，未做跨机/移动端对比。
- 桥接是**请求级合并**，没有跨 span 的引导前缀缓存持久复用（gap 字节会被重新传输）；跨资产桥接后的区间仍由主线程 Range 取回、按资产段分发给 Worker 解码（同 Phase E2 路径）。
- 更深 GPU 虚拟地址 / 多级页表 / 显存回收查询、旋转/非均匀缩放实例变换、跨 GPU/移动端矩阵仍留后续（#1059 carry-over / #1063 / #1065）；其中 GPU 虚拟地址/多级页表已由 Phase F-B Phase 2（§9.8，opt-in）实现页表 buffer/TSL 查表/共享页池桥接，**默认路径不替换**，显存回收查询与 `compact()` 仍留后续。

---

## 9.8 #1059 Phase F-B Phase 2（2026-12-22）：GPU 虚拟地址/多级页表页池桥接（opt-in）

> 状态：已实现 + 单测 + 浏览器 headless 证据/量化；**显式 opt-in（`WorldDemo ?vm=1`），默认关闭**，现有共享 GPU 4 KB 页池默认流式渲染路径不变。设计/接口/限制/回滚见 [virtual-mesh-virtual-memory.md](./virtual-mesh-virtual-memory.md) §3–§7；证据 pinned `pr-screenshots@1af4543/1059h/`（report.json / vm-off.png / vm-on.png / README.md / manifest.json）。

### 9.8.1 机制与 API

- **Phase 2a GPU 页表缓冲/TSL 查表**：新增 `GPU/virtual-page-table.ts`（`createGpuPageTable`/`decodeGpuPageTableLookup`）：复用 Phase 1 8 B PTE/4 KB 页表页序列化布局，映射为 `array<u32>` storage buffer（2 词/PTE、1024 词/页、256 B 对齐、根表索引 0 在偏移 0；容量 `maxTables×4096 B`，默认 64 表=256 KiB）；`sync()` 逐页表页 diff 增量 `queue.writeBuffer`；无 device 回退 CPU 镜像；`lookup()`/`decodeGpuPageTableLookup` 与 shader 同语义（status 0/1/2、越界/未映射/valid 保护）。`shaders/tsl/virtualMemory.ts`（`buildVmPageTableLookupShader`）TSL 单源 4 级展开查表 compute（3 storage+1 uniform，uniform `params=(queryCount,maxTables,0,0)`，输出 `[physicalPage,meta,status,leafTableIndex]`）；`GPU/virtual-page-table-lookup.ts`（`runGpuPageTableLookup`）真实 compute 分发/预热/回读/计时/编译信息收集。
- **Phase 2b 共享页池桥接（opt-in）**：新增 `GPU/virtual-memory-pool.ts`（`createVirtualMemoryPoolBridge`）：把共享 GPU 页池每个驻留逻辑页 `ownerId#pageId` 映射到稳定 48-bit VA + 4 KB 逻辑物理页槽（`resolvePhysicalPage` 返回共享页池 `SharedGpuPageLayout` 四流块偏移；不复制页池显存）；`onPageInstalled/onPageEvicted/remapPage` 驱动 `mapPage/unmapPage/remapPage` + PTE 增量同步；`reconcile()` 以共享页池 resident 集合为权威修复漂移；`onFeedback`/`onGhostBypass` 接入控制器新增可选回调 `onFeedbackApplied`/`onGhostBypass`（刷新 `lastTouchFrame`、统计命中/缺页/旁路页、检查 ghost 祖先无误映射）；`isStale` 按物理页槽/mappingEpoch/PTE generation 判过期；页表页上限/物理页槽上限/VA 耗尽/无设备均优雅降级（`fallbackActive/fallbackReason/errors`），不抛错打断渲染。
- **接线与开关**：`VirtualMeshStreamingOptions.virtualMemory` 显式传入才启用（缺省不启用）；`VirtualMeshStreamingSetup` 仅在启用时挂 `onUpload/onEvict` 与控制器回调，并在 `memory.virtualPageTableBytes/UsedBytes`、`stats.virtualMemory` 暴露统计；`WorldDemo ?vm=1` 创建桥接（`maxTables=64`、`maxPhysicalPages=4096`）并在 `window.__vmWorld` 暴露 `getVirtualMemoryStats/getVirtualMemoryMapping/listVirtualMemoryMappings/reconcileVirtualMemory/verifyVirtualMemoryCpu/verifyVirtualMemoryLookup/getLastDisposedVirtualMemoryStats`；未传 `sharedGpuPool`/不同页池实例时抛明确错误；默认 `?streaming=1`（及无 `vm=1`）行为不变。

### 9.8.2 量化验收与证据（最终 clean head，Chrome headless 真实 WebGPU，1440×840）

- 脚本 `scripts/verify-virtual-mesh-virtual-memory-phase2.mjs`，同世界包 `world_demo.vwp1`（3 资产/4 VTC1 贴图/3 实例/3 runtime）A/B：`?streaming=1&bc=1`（baseline 现有共享页池）vs `?streaming=1&bc=1&vm=1`（Phase 2 桥接），同相机/autoRotate=false/HUD 隐藏；**43/43 checks PASS**（含 `zeroRequestFailures` 独立失败请求检查；最终精确值/字节 SHA 以 pinned `report.json` 为准）。
- **画面/错误**：两用例 0 console/page/validation/requestFailed error；截图 1440×840 非背景 14.6%，PNG 字节完全一致（sha256 `c357f8a922e8bb0f9f3b1e8766bf7d97b6461f29b68abaad89c42c42724007cb`，297,471 B）→ 逐像素差异 **0 / 1,209,600**（mean/p95/max=0），默认路径未被强制替换、无画面回归。
- **GPU bytes/元数据**：`getDeviceBufferStats().bufferMemory` off **27,754,972 B** → on **28,017,116 B**（差值 **262,144 B** = 页表缓冲容量 64×4096）；共享池 `gpuBufferBytes` 两用例均 **8,383,488 B**；页表实际使用 **4 表 = 16,384 B**、同步 5 次/写 8 页表页/32,768 B，映射页 **5** = 页池驻留页 **5**（3 owners），物理页槽在用 5/峰值 5，reconcile 漂移 0，`errors=0`。
- **查表正确性/耗时**：CPU 镜像校验 `checked=11, valid=10, unmapped=1, mismatches=0`；真实 GPU compute 查表（TSL WGSL）回读 262,144 B 与 CPU 序列化 **0 mismatch**、8 查询（6 valid/2 unmapped）**0 mismatch**、generation 5 页 **0 mismatch**、编译 0 error/0 warning；同 VA 集合 16,384 查询×4 repeats（多次本机采集范围）：GPU compute **2.5–4.5 ms**（≈ **35–75 ns/query**）+ 回读 1.5–5.0 ms，CPU translate **5.0–11.0 ms**（≈ **90–170 ns/query**）→ GPU 计算查表吞吐约 **1.2–4.0×** CPU（含回读与 CPU 同量级；逐次精确值以 pinned report 为准；单机采集，非跨 GPU 矩阵，不代表端到端渲染必然提速）。
- **帧时间/Worker**：收敛后稳态 120 帧 requestRender（多次采集范围）：off p50 **16.4–17.0 ms**/p95 **16.5–20.0 ms**，on p50 **16.4–17.0 ms**/p95 **16.5–20.0 ms**（阈值 on p95 ≤ off p95×1.5+4 ms）；加载/收敛期采样样本数随收敛轮次/网络波动（多次采集 off 40–198 帧 / on 59–88 帧，p95 随之变化，仅如实记录不作比例判据，逐次见 pinned report）；世界流式 `workerJobs=4`/共享解码池 `totalJobs=4`、贴图 mip `workerJobs=4`/decode `workerJobs=0`（`bc=1` 直传不 RGBA8 解码），`mainThreadBlockMs` 全 0。释放后 `virtualMemory.disposed=true`/`pageTable.disposed=true`、共享页池 `residentPages=0/owners=0/usedBytes=13,312 B`、无新增 error。
- **测试/文档**：新增 `test/virtualMemoryGpuPhaseF.spec.ts` 10 条 + `test/virtualMemoryPoolPhaseF.spec.ts` 9 条（共 2 文件/19 条，含 fake GPUDevice/fake compute 驱动真实宿主链路、LRU/淘汰/reconcile/ghost/feedback/generation/stale/越界降级/真实 `createVirtualMeshStreamingController` 钩子接线）；验收脚本回归 `scripts/test/virtualMemoryPhase2Verify.spec.ts` 3 条（失败请求必使 `zeroErrors`/`zeroRequestFailures` 失败）；`packages/virtual-mesh` **60 文件（56 passed + 4 skipped 基准）/ 439 passed + 4 skipped（443）**；全仓排除无关 `gateExitCodesRoster.spec.ts` **502 文件（498 passed + 4 skipped）/ 5,306 passed + 5 skipped（5,311）**（含该 spec 503 文件/5,331+5）；`virtual-mesh` 覆盖率实测 行 85.3/语句 83.6/分支 76.5/函数 89.1（文件 83/88），地板/一致性通过；证据 pinned `pr-screenshots@1af4543/1059h/`（report/vm-off/vm-on/README/manifest）；复现命令 `node scripts/verify-virtual-mesh-virtual-memory-phase2.mjs --out tmp/vm-phase2-browser --port 3057`；合并后 Pages URL `.../preview/engine/src/renderer/VirtualMeshWorldDemo.html?streaming=1&bc=1&vm=1`（PR 阶段 Pages 仅构建不部署）。

### 9.8.3 收益结论、限制与回滚

- **收益结论（如实，不替换默认路径）**：逻辑层稀疏 VA/页表/代际/淘汰同步完整落地，GPU 批量查表吞吐约 1.2–4.0× CPU（单机多次采集范围，逐次精确值见 pinned report）；但现有共享页池直接块偏移寻址已无查表成本，Phase 2 引入固定 256 KiB 元数据 + 每页安装/淘汰页表写入（本场景 32 KiB）与 CPU 桥接开销，稳态帧时间未见改善（p50/p95 在噪声范围一致），且 WebGPU 物理绑定约束未解除，故保持 **opt-in**，待真实页表驱动查表/间接页目录场景再评估默认化。
- **限制/剩余**：`compact()` 空页表回收未做（未改 Phase 1 语义；GPU sync 已预留收缩写 0 路径）；页表缓冲固定容量 256 KiB、物理页槽 4096 上限（大世界需调参/分 VA 子空间）；物理页槽为逻辑槽号 + 布局侧表，未把渲染顶点/索引 fetch 改成页表间接寻址；本场景仅 5 驻留页/0 淘汰，淘汰/重装/remap generation/stale 由单测（LRU 压力/fake compute）覆盖；`?vm=1` 仅单机 Chrome headless 单次采集，非跨 GPU/移动端矩阵；未改 ORM/AVIF/VWP1/PR #1120 TSL 文件；未 npm publish/未推 tag。
- **回滚**：不传 `VirtualMeshStreamingOptions.virtualMemory`/不加 `?vm=1` 即走原默认路径；彻底回滚只需移除本批新增文件与可选接线（`GPU/virtual-page-table*.ts`、`GPU/virtual-memory-pool.ts`、`shaders/tsl/virtualMemory.ts`、两个新 spec、验证脚本、`streaming-controller` 两个可选回调、`VirtualMeshStreamingSetup`/`data/VirtualMeshStreaming`/`VirtualMeshWorldDemo` 的 opt-in 接线），Phase 1 `virtual-memory.ts` 及其测试未改动。

---

## 10. 风险、已知限制与后续映射

| 风险/限制 | 影响 | 后续 |
|---|---|---|
| **Phase B 共享 4 KB 池未接入统一 GPU 缓冲**（逻辑分配/回收/引用计数 + 回调注入；每 runtime 仍独立预分配 `payloadArena + renderArena`） | 共享池的显存节省为真实页尺寸确定性量化/Node 基准（8 MB 153 页 vs 固定 129、同页省 15.24%），尚未在浏览器 GPU 上多 runtime 共用同一组缓冲区验证；多资产场景 GPU 显存仍按 runtime 叠加 | **Phase C**：统一 GPU 4 KB 块 arena（vertexPos/vertexNormal/indices/payload 共享缓冲 + 块偏移装配 `vertBase/indexBaseWord`），替换每 runtime 预分配；`SharedPagePool` 的 onUpload/onEvict 已为接线留接口 |
| **大场景 feedback ring 默认上限 2048 截断**：`citadel_1024` 默认视角选中簇 18,380 / 1,141 页 > 2048；原子写顺序帧间抖动导致需求集合漂移/churn | 默认配置下大场景难以收敛（Phase B 实测默认 ring 时 48 MB 也 churn 未收敛） | Phase B 已提供 `feedbackRingSize`/`?ringSize=32768`（96 MB 收敛用）；**Phase C**：用 `feedbackCount` 检测截断并自动扩容/blend CPU 需求或页级聚合反馈 |
| **低预算压力 churn**：`citadel_1024` 32 MB（465 槽）vs 默认视角需求 ~1,290 页 | Phase C 准入已抑制 churn（淘汰约 45 vs 基线约 2 万/旧基线 10,222）但仍需求 > 容量未收敛；**Phase D 预算感知 LOD 后 32 MB 收敛约 1.3–1.7 s / 0 淘汰 / 64×206 / 7.92 MB，36 MB 收敛约 1.3–1.7 s / 0 淘汰 / Worker 约 66–67×206 / wire 约 8.2–8.3 MB**（精确值见 §9.3.2 与 pinned report） | 已修（Phase D）；剩余：更深 GPU 虚拟地址/显存、同资产不同变换去重（§9.3.4） |
| **10M+ 收敛依赖预算/配置**：96 MB（1,396 槽）收敛（Phase D 约 1.6–2.4 s 量级 / Worker fetch+合并 Range 约 158–165 次）；浏览器单次 headless Chrome 159 / adapter 仅识别 nvidia/ampere，非跨 GPU 矩阵 | 96 MB 预算 + 自适应 ring 为本机口径；低端 GPU/小显存设备需降 LOD/阈值/预算 | #1063 跨 GPU/浏览器阈值基线；Phase D 预算感知 LOD/Worker fetch |
| **共享池 GPU 帧缓冲/每资产 Worker 池**：VWP1 每资产独立 Worker 解码池、主线程 Range 拉取、贴图 `loadAllTextures` 顺序 4 次、无 HTTP/2 合并/gap planner | 多资产规模增大时请求数与 Worker 数线性增长；世界前缀/每资产引导各 2 次 Range（首字节延迟） | **Phase C 已修**：世界级共享 decode pool、贴图并行 Range；**Phase D 已修**：Worker 内 fetch + 多段合并 Range（§9.3）；**Phase E 已补**：RTT 自适应 HTTP/2 gap planner + 资产级跨 slice 合并 + 桥接间隙缓存（单测覆盖，本场景 `bridgedSlices=0` 未命中）+ `world.fetchDecodePages` 世界级规划；**Phase E2 已补**：浏览器世界运行时接入世界级 planner/调度器（§9.5）、小世界资产引导合并、跨资产 span 合并路径（低延迟评估包未触发，单测覆盖）；**Phase F-A §9.7 已交付请求级 opt-in 引导前缀桥接（默认关闭）；剩余为持久跨 span 缓存/大世界评估等未做**、真实素材/AVIF 默认进 VWP1 |
| **世界示例流式限制**：`VirtualMeshWorldDemo ?streaming=1` 每实例独立 runtime/arena（3 实例 3 runtime），同资产多实例默认复用同一流式资产（Range/解码页缓存/Worker 解码共享，`?shareAssets=0` 回退旧副本）；同资产共享收益以 `network/instanceShare` 口径为准（`worldStats` 仅主 `streamingWorld`，不含 `extraStreamingWorlds`；报告含 `extraWorldsStats`/`worldStatsReconciliation` 对账）；`instanceTransform` 仅平移+均匀缩放（旋转/非均匀未接），#1059 Phase F 起改由着色器 `instanceTransform` uniform 施加（顶点流保存资产局部坐标）；流式 `verifyTriangleCulling()` 的 CPU 参考（CPU 侧 arena 镜像）未维护，流式以 `getRuntimeStates()` GPU 统计与画面对照为准 | 多实例/旋转世界需更多显存/请求；重叠实例仍靠 `shadeOverlay`（无跨 runtime 深度合并）；**Phase F 已把 `vertexPos/vertexNormal` 与 indices/payload 一并纳入跨变换实例 GPU 共享（§9.6，四流省 usedBytes 3,937,280 B / 28.78%、uploadBytes 3,937,280 B / 28.81%、真实 GPU 回读 0 mismatch、去重开关画面 0 px；仅证明流式收敛、驱逐与资源节省回归通过，不外推整体渲染性能无回退）；** 旋转/非均匀变换、流式无逐记录 CPU 校验仍留后续 | **#1062/#1063**：同资产多实例解码共享（§9.4）+ 四流 GPU 解码流去重（§9.5/§9.6）已补；单场景实例矩阵/深度合并、旋转/非均匀变换、编辑器接入、流式 CPU 镜像/逐记录校验留后续 |
| **Pages/预览站**：主站已实测 `.vgc`/`.vwp1` Range 206（§8）；但 Phase B `?streaming=1`、新脚本/共享池/大资产场景尚未部署到主站；Draft PR 无 preview 标签/预览 URL | 本地 headless 验证为准；合并后需按 `preview:VirtualMeshWorldDemo` 标签线上实测入口/meta/目标页/资产 200 + Range 206 + 0 error | 合并前按 M2 验收流程补线上预览实测；#1064 正式站/Range 文档 |
| GPU 装配文件 `VirtualMeshStreamingSetup.ts`（含 Phase B `instanceTransform`）Node 单测未覆盖（依赖真实 device/View） | 覆盖率靠浏览器验收兜底；重构需 e2e 回归 | #1065 Phase C mock device / #1063 e2e |
| 静态回退路径的 `.vgc` 整包（`?streaming=0`）仍在主线程同步解码；世界静态整包同理 | 回退时大资产主线程卡顿（保留 M1 既有行为） | #1060 Phase C / Worker 静态解码可选 |
| 依赖 Chrome/Edge WebGPU（`bgra8unorm-storage`、storage ≤8） | 无 WebGPU 环境仅回退提示/网格路径 | #1061 移动端兼容 / #1064 回退文档 |
| Phase B `streamingPhaseB.spec.ts` 未覆盖分支（`SharedPagePool` 部分异常/手动淘汰、`world-streaming` 部分取消/整包切分边界、`VirtualMeshStreamingSetup` GPU 路径） | 覆盖率以实测为准；关键路径已有单测+浏览器 40/40 验收 | #1065 Phase C 补边缘 / mock device |

> **Phase C 状态更新（2026-12-17，本批）**：上表中「统一 GPU 4 KB 缓冲装配」「大场景 ring 默认 2048 截断」「32 MB churn 准入」「共享 decode pool/贴图并行」四项已由 §9.2 落地（真实 GPU e2e 42/42）；仍保留的限制：32 MB 不收敛（预算<需求）、GPU 页池按流分区/4 KB 取整收益收敛（138 页 vs 129 槽）、View 缓存持有导致 device buffer 不即时回落、Worker 内 fetch/多段合并 Range 未做、跨 GPU/移动端矩阵与更深虚拟显存留后续；共享池容量/比例/释放口径见 §9.2.4（池自有资源已释放；设备侧剩余由引擎 View 管线/绑定组缓存持有；整机无泄漏未由单次快照证明）。
>
> **Phase D 状态更新（2026-12-17，历史基线）**：上表「32 MB 低预算不收敛」「Worker 内 fetch/多段合并 Range 未做」两项已由 §9.3 落地（10M+ 32/36 MB 预算感知 LOD 收敛 + Worker 内 fetch 合并 Range，浏览器 63/63 PASS）；当轮仍保留：更深 GPU 虚拟地址/显存、同资产不同变换页面去重、真实 1K/2K 素材/AVIF 默认/全通道 BC 直传、world 跨 slice 合并与 HTTP/2 gap planner、跨 GPU/移动端矩阵（历史口径；同资产不同变换 indices/payload GPU 解码流去重已由本 PR #1106 Phase E2 补齐，全通道 BC 直传世界贴图/Worker 贴图解码已由 #1105 合入；剩余 AVIF 直存 VWP1/AVIF→BC 与更深显存/跨 GPU 矩阵见 §9.5.4/§10）。
>
> **Phase E 状态更新（2026-12-18，历史基线；P2 校正后）**：Phase E 时「HTTP/2 gap planner」「同资产多实例共享流式资产」落地；当时浏览器世界运行时仍直调 `asset.fetchDecodePages`，世界评估无世界级规划计数（20 span/94 slice 为资产级合并），该缺口已由 **Phase E2（§9.5）** 关闭：运行时经世界页调度器接入 `world.fetchDecodePages`/`planWorldSliceSpans`（评估包 `worldPlanCalls=6 / worldPlannedSpans=16 / worldMergedSpans=10(55 slice) / worldDedupedPages=39`，A/B 省 6×206/422,257 B/17.88%）；资产引导合并（world_demo 8×206 省 5 次）、跨资产 span（单测显式覆盖，低延迟评估包间隙含引导前缀未触发）、同资产不同变换实例 GPU indices/payload 去重（省 1,220,608 B/10.34%，真实 GPU 回读 0 mismatch）已补；真实 2K PBR 经 VWP1 贴图 4×206/14,680,320 B 复测通过。仍保留：`vertexPos/vertexNormal` 跨变换实例共享（需 shader 侧实例变换分离）、更深 GPU 虚拟地址/多级页表、大世界跨资产桥接/引导缓存复用、AVIF 直存 VWP1/AVIF→BC 等（全通道 BC 直传世界贴图/Worker 贴图解码已由 #1105 合入）、跨 GPU/移动端矩阵（归 #1059/#1060 carry-over / #1063 / #1065）。
>
> **Phase F 状态更新（2026-12-22，本批）**：上表「`vertexPos/vertexNormal` 跨变换实例共享（需 shader 侧实例变换分离）」已由 §9.6 落地：render/PBR/shadow/visibility/triCull 统一 `instanceTransform` uniform，共享 GPU 池四流（vertexPos/vertexNormal/indices/payload）跨实例复用块与上传（评估包 usedBytes 省 3,937,280 B / 28.78%、uploadBytes 同样省 3,937,280 B / 28.81%，`citadel_128` 第二实例根页 `byteSize=0`，真实 GPU 回读 0 mismatch，去重开关画面 0 px），流式（着色器变换）vs 静态（CPU 烘焙）同相机强差异 0.2698%；内存释放口径见 §9.6.2（共享池自有资源已释放；设备侧剩余由引擎 View 管线/绑定组缓存持有；整机无泄漏未由单次快照证明）；仍保留：更深 GPU 虚拟地址/多级页表、大世界跨资产**跨 span 引导缓存持久复用**（请求级引导前缀桥接已由 Phase F-A §9.7 opt-in 实现、默认关闭）、旋转/非均匀缩放实例变换、AVIF 直存 VWP1（离线 AVIF→BC 批量已由 #1060 Phase F-A 补齐，见 [world.md](./virtual-mesh-world.md) §16）、跨 GPU/移动端矩阵（#1059/#1060/#1063/#1065 后续）。
>
> **Phase F-B Phase 2 状态更新（2026-12-22，本批）**：GPU 虚拟地址/多级页表已由 §9.8 落地为 **opt-in（`?vm=1`，默认关闭）**：GPU 页表 storage buffer/TSL 查表/共享页池页槽+LRU+ghost+feedback+generation 桥接，真实 GPU 查表 0 mismatch、截图 0 px 差异、约 1.2–4.0× 查表吞吐（单机多次采集范围）；因默认共享页池已无查表成本、额外 256 KiB 元数据与页表写入未见帧时间收益且 WebGPU 物理绑定未解除，**不替换默认流式渲染路径**；仍保留：空页表 `compact()` 回收/显存回收查询、真实页表驱动间接寻址场景再评估、大世界跨 span 引导缓存持久复用、旋转/非均匀缩放实例变换、跨 GPU/移动端矩阵（#1059/#1063/#1065 后续）。

**与 #1065 / #1061 / #1063 / #1064 衔接**：#1059 测试对象已按 [virtual-mesh-tests.md](./virtual-mesh-tests.md) 的约定放于 `packages/virtual-mesh/test/streaming*.spec.ts`（Phase B 新增 `streamingPhaseB.spec.ts` / 默认 skip `streamingPhaseBBench.spec.ts`），CI 自动纳入（无新 workflow）；`#1065 Phase C` 可继续补多资产/边缘 mock 与 `VirtualMeshStreamingSetup` GPU 覆盖；`#1061` 共享 `VirtualMeshRuntime.ts`/`cull.ts`/`page-pool.ts` 时须保持流式 feedback pass/页池接口（新增文件为主，修改点集中在 `VirtualMeshRuntime.ts` 的 `streamingAsset`/`streaming` 分支、`VirtualMeshStreamingSetup.ts` 实例变换/透传、`streaming-controller.ts` 降频/ghost 统计）；`#1063` 可复用两个 demo/bench 脚本输出作为性能/视觉基线输入；`#1064` 需记录服务端 Range 要求与示例站点部署验收（主站 Pages `.vgc`/`.vwp1` 206 已实测，Phase B 页面待合并部署）。

## 11. 许可与来源声明

- 本批新增代码/脚本/测试/文档/基准数据均为 feng3d 原创（MIT）；VGC1 容器/解码由 #1060 Phase A（`docs/virtual-mesh-codec.md`）提供，本批未修改 VGC1 格式契约（仅新增兼容的引导解析入口与消费端）。
- 未从 `webgpu-virtual-mesh`（VM 参考仓，commit `563e2b04`）复制代码；`streaming-manager`/`static-range-source`/`dag-residency`/`gpu-pool`/`shared-pool` 仅作架构思路参考（对照见 §9）；VGC1/rANS/VMZ8 解码复用本仓 `@feng3d/virtual-mesh` 既有实现（其中 `meshlet-decoder.ts` 为 Apache-2.0 复用文件，声明见 `THIRD_PARTY_NOTICES.md` 与 [virtual-mesh-compliance.md](./virtual-mesh-compliance.md)）。
- 示例资产 `citadel_128.vgm` 为 M1 既有入库预览资产（2,470,327 B，sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`）；`.vgc` 由确定性离线编码器/构建插件生成（1,265,377 B，sha256 `1841d6c9d971c89f57e3f98e5248b9e8facc1f54279a57514a697317f8dd9a8b`），大资产不入库。
- **Phase B 新增** `GPU/shared-page-arena.ts`/`shared-page-pool.ts`、`streaming/{world-streaming,multi-asset-residency,feedback-throttle}.ts`、`dag-residency` ghost 扩展、`streaming-controller` 降频/ghost 统计、测试/基准/验收脚本均为 feng3d 原创（MIT）；未复制 VM 参考代码，仅借鉴「共享 4 KB 池」「ghost bypass」「多资产世界」思路（对照见 §9）；`citadel_1024.vgc`（62,818,296 B，sha256 `d003add933b248654c49a90f4c02e98a3a14b2beda2afc3bf3576512c06c6e73`）为本地 #1060B 产物，仅验收时临时复制、测后删除，不提交仓库。
- **Phase C 新增** `GPU/shared-gpu-page-pool.ts`、`streaming/feedback-ring` 自适应策略、`streaming-controller` 准入控制、`worker-decode-pool` 共享多资产池/worker 协议 `assetId`、`world-streaming` 贴图并行 Range、测试/基准/验收脚本与文档均为 feng3d 原创（MIT）；未复制 VM 参考代码；`citadel_1024.vgc`（62,818,296 B，sha256 `d003add933b248654c49a90f4c02e98a3a14b2beda2afc3bf3576512c06c6e73`）由本地 `tools/vgm-offline/pack-vgc1.mjs` 从本地 `.vgm` 编码验证，仅验收时临时复制、测后删除，不提交仓库。
- **Phase E 新增** `streaming/range-gap-policy.ts`、`streaming/range-gap-planner.ts`、`slice-source` 桥接间隙缓存、`world-streaming` 世界级缺口规划（`world.fetchDecodePages` API）、同资产多实例共享流式资产、测试/验收脚本与文档均为 feng3d 原创（MIT）；仅参考 VM 参考仓的 RTT 自适应 gap bridging/全局协调思路，未复制代码。
- **Phase E2 新增** `streaming/world-page-scheduler.ts`、`range-gap-planner` 跨资产分段合并、`streaming-loader` `prefetchedSlices`、`world-streaming` 跨资产 span/资产引导合并、`shared-gpu-page-pool` `dedupeDecodedStreams`（indices/payload 跨实例共享与引用计数）、`streamingPhaseE2.spec.ts`、验收脚本扩展与文档均为 feng3d 原创（MIT）；未从 VM 参考仓复制代码。本地评估世界包 `world_eval.vwp1`（Phase E2 重建：5,975,936 B，sha256 `b90f51adb83d8e66b4c7c2c7c969c6f9ebc70b17ac0f1907a2d3af81abfac2dc`；Phase E 旧包 5,976,512 B，sha256 `3216698ad3f51246ee3246f3700780490d3988b28c4d57720aaddbb3ef459476`）均由仓库内 `citadel_128.vgm`/`small_16.vgm`、本地 `citadel_256.vgm` 与 4 张 128² 程序化 VTC1 临时打包；`world_real_eval.vwp1`（Phase E2 重建：15,963,520 B，sha256 `4c9945391c5ab4d1ea3430a2fa4d08598eae9792ed6efb44fa5e39d53f77e7aa`；旧包 15,963,968 B / `b825362b…`）使用 Khronos glTF Sample Assets `Models/DamagedHelmet` 2K 四通道素材（**CC-BY-4.0**，作者 ctxwing / theblueturtle_，<https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/DamagedHelmet>），本地离线转 VTC1 仅评估、不入库、不随仓库分发；`citadel_1024.vgc` 验收时临时复制、测后删除。
- **Phase F-B Phase 2 新增** `GPU/virtual-page-table.ts`、`GPU/virtual-page-table-lookup.ts`、`GPU/virtual-memory-pool.ts`、`shaders/tsl/virtualMemory.ts`、`test/virtualMemoryGpuPhaseF.spec.ts`、`test/virtualMemoryPoolPhaseF.spec.ts`、`test/helpers/fakeGpuComputeDevice.ts`、`scripts/verify-virtual-mesh-virtual-memory-phase2.mjs` 与文档均为 feng3d 原创（MIT）；未从 VM 参考仓复制代码；未修改 Phase 1 `streaming/virtual-memory.ts` 及其既有测试、未改 ORM/AVIF/VWP1/PR #1120 TSL 分支文件；未 npm publish/未推 tag/未改许可。
- 截图/临时产物仅位于本机 `tmp/`（不提交仓库，AGENTS.md §18.2）；PR 正文/评论不包含本地绝对路径。
