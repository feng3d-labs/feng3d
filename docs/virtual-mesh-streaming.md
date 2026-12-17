# 虚拟几何流式加载与页缓存（M2 #1059 Phase A 最小闭环）

> 现状：✅ 已落地（Phase A：HTTP Range 206 分片引导/切片、Worker 解码池、GPU 页池/LRU 淘汰/feedback ring 反馈、页级 DAG 驻留、静态回退、可重复 demo/测试与量化）；多资产世界包、共享 4 KB 块跨资产 arena、ghost-ancestor bypass、10M+ 大资产浏览器实测与完整跨平台/CI 基线留 #1059 Phase B / #1065 / #1061 / #1063 / #1064（见 §10）。
>
> 关联 issue：[feng3d-labs/feng3d#1059](https://github.com/feng3d-labs/feng3d/issues/1059)（M2 里程碑 #11）；契约输入：[virtual-mesh-codec.md](./virtual-mesh-codec.md)（VGC1 v1.0，已冻结，本批未改格式）、[virtual-mesh-runtime.md](./virtual-mesh-runtime.md)（M1 运行时）、[virtual-mesh-tests.md](./virtual-mesh-tests.md)（测试清单）。
>
> 本文件所有量化数字为 2026-12-17（CST）本机单次 headless 验收结果，原始数据见 [benchmarks/1059-streaming-bench.json](./benchmarks/1059-streaming-bench.json) / [benchmarks/1059-streaming-bench.csv](./benchmarks/1059-streaming-bench.csv)。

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
| 测试 | `packages/virtual-mesh/test/streaming*.spec.ts`（8 个文件 / 36 条） | 见 §7 与 [virtual-mesh-tests.md](./virtual-mesh-tests.md) |

**非目标 / 留待后续（Phase B 及后续 issue）**

- 多资产/整站世界包（WMT2/共享资产目录）与**跨资产共享 4 KB 块 arena**（#1060 Phase B / #1059 Phase B）；本批为单资产页池（每资产一块预算 arena）。
- VM 的 ghost-ancestor bypass / group-ready 位图状态机：本批 `includeAncestors` 为可选保守父页闭包，默认只请求选中页（切集最小必要页），不做 ghost 祖先跳过优化。
- 10M+ `citadel_1024` / 多模型场景的浏览器实测：本批浏览器验收使用入库预览资产 `citadel_128`（2.36 MiB VGM → 1.21 MiB VGC，200 页）；大资产仅由元数据公式/单测与既有 #1055/#1075 证据覆盖（见 §5.3 诚实边界）。
- 压缩/decode 多线程进一步吞吐优化、HTTP/2 多路复用合并 planner、跨平台/浏览器矩阵与性能阈值回归基线（#1063/#1065 Phase B）。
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
- 未做 ghost-ancestor bypass（Phase B）；本批无「不必要簇」的父页冗余预取（默认路径只取选中页）。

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
# 1) 单元/集成测试（17 个常规测试文件 / 105 条通过 + 1 个默认 skip 基准 spec；含 #1059 新增 8 文件 / 36 条）
npx vitest run packages/virtual-mesh          # 或 npm run test:virtual-mesh

# 2) 全量单测 + 覆盖率门禁 + 覆盖率虚高自检 + 按包地板
npm run test:coverage

# 3) 可重复 demo / 验收脚本（自动启动 Vite dev server + headless Chrome；需先 npm ci 且本机有 Chrome）
node scripts/virtual-mesh-streaming-demo.mjs --out tmp/vm-streaming-evidence \
     --report-json docs/benchmarks/1059-streaming-bench.json

# 4) 独立 Range 服务器（手动调试示例页/curl 验证 206）
node tools/vgm-offline/range-server.mjs --root packages/feng3d/examples/resources --port 8087
#   curl -r 0-255 -D - http://127.0.0.1:8087/virtual-mesh/citadel_128.vgc   （需要先有 .vgc 或由 Vite dev 生成）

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

**覆盖率（本机 `vitest run --coverage` 实测，2026-12-17）**：`virtual-mesh` 32 个受统计源文件 / 28 有覆盖（未覆盖：`index.ts` barrel、纯类型 `data/VirtualMeshStreaming.ts`、GPU 装配 `logic/VirtualMeshStreamingSetup.ts`、Worker 入口 `streaming/decode-worker.ts`——由浏览器验收覆盖其真实路径）；语句 **75.13** / 分支 **67.05** / 函数 **82.11** / 行 **78.88**（合并 #1060 Phase A 基线 74.6 / 65.6 / 80.4 / 79.6）；全量 **431 files（430 passed + 1 skipped + 1 基准 skip） / 4,858 passed + 2 skipped**；全局 **66.11 / 56.38 / 60.58 / 67.16**（阈值 `52/42/45/52` 未变）。`scripts/coverage-floors-baseline.json` 仅按实测上调 `virtual-mesh` 地板（语句 75.13 / 分支 67.05 / 函数 82.11 / 行 78.88，history 已记录）；`check-coverage-inflation` 通过；`coverage-by-package-floors` 通过（其它包地板未动）。

> 说明：`logic/VirtualMeshStreamingSetup.ts` 与 `logic/VirtualMeshRuntime.ts` 的 GPU 装配/提交路径依赖真实 WebGPU device 与 feng3d `View`，Node 单测只覆盖可注入的纯逻辑部分；其真实路径由 `scripts/virtual-mesh-streaming-demo.mjs` 在 headless Chrome 中端到端验证（28/28 PASS，0 console/page/validation error）。#1065 Phase B 可继续补 mock device 或浏览器 e2e 覆盖该文件。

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

**AC 闭合表（issue #1059 正文）**

| AC | 证据 | 状态 |
|---|---|---|
| 多模型/超大场景可在显存预算内稳定浏览，加载时延与页命中率有量化记录 | 单资产 `citadel_128`（200 页 / 3,520 簇）在 8 MB（129 槽）预算内收敛（80 页需求驻留 81 槽，命中率 66.7%），6 MB 预算视角切换触发 28 页淘汰并重新收敛；2 MB 预算**不超容量**（32/32）、如实 `converged=false`；加载/收敛/命中率/淘汰数据见 §8 与 bench JSON/CSV | ✅ Phase A 单资产预算内稳定浏览与量化；多模型/10M+ 浏览器实测与跨资产共享 arena 留 Phase B |
| Range 请求、Worker 解码、页池淘汰与反馈闭环有可重复 demo 与测试 | `scripts/virtual-mesh-streaming-demo.mjs` 28/28 PASS（Range 206 28 次/0 整包、Worker 27 任务/主线程解码 0 ms、页池淘汰/反馈、视角切换、预算不足、CPU 兜底、query 模式、fallback）；8 个新测试文件 / 36 条（含真实 Range server + 假 Worker 池 + 页池 + mock feedback ring 端到端 bit-exact 集成测试） | ✅ |
| 与原型最小闭环无缝切换，非流式静态加载路径保留为回退 | 运行时 `streaming` 选项 + 自动探测/回退（非 VGC1/200 整包/错误→整包静态）；`?streaming=0` 静态整包路径与流式收敛画面像素级一致（强差异 0）；无 WebGPU/资产缺失回退现有网格路径；既有 69 条测试保持通过 | ✅ |

## 9. 与 #1075 / VM 参考流式实现对照与口径差异

> 参考来源：VM 参考仓（`webgpu-virtual-mesh` @ `563e2b04`，外部只读参考副本）的 `streaming-manager.ts`、`static-range-source.ts`、`dag-residency.ts`、`gpu-pool.ts`、`shared-pool.ts`、`decode-pool.ts`——仅阅读思路，**未复制代码**；许可按非商用口径记录，不阻断。

| 维度 | VM 参考实现（仅借鉴思路） | 本批 feng3d Phase A | 可比性/口径差异 |
|---|---|---|---|
| 元数据/传输 | 每资产 `.vmt3.gz`/世界 `.wmeta.gz`；`VgsGapPageCache` + 合并/间隙 Range planner（远程/本地分策略） | VGC1 单文件自包含：Header+索引+元数据+RootData 连续引导前缀（2 次 Range）；slice 固定 4 页（VGS1 记录独立），slice 字节 LRU + 在途合并；`Range`/`?r=` 两模式 | **仅参考**：VM 面向多资产世界/CDN，本批单资产、单文件；VM 的合并 planner 未移植 |
| Worker 解码 | 共享 decode pool，Worker 内 fetch+decode，多线程 VGS1/VMZ8 解码 | 主线程 Range 拉取 + 预解码页缓存 → Worker 池仅解码（复用运行时同一 `decodeVgcSliceRange`）；取消/重建/降级；无 fetch-in-worker | **仅参考**：本批主线程零解码但网络请求仍在主线程；Worker 内 fetch 可作 Phase B 优化 |
| GPU 页池 | 4 KB 块跨资产共享 arena、页表/加载帧缓冲、`updateLastUsedFromGpu` 反馈、优先级/邻页合并淘汰 | 单资产页粒度槽位 arena（`slotBytes` 预算公式）、pinned 根页、确定性 LRU（feedback 时间戳/安装序）、簇元数据常驻 + 页解包 render arena + 16 KiB payload arena | **不可直接对比**：VM 4 KB 共享块与跨资产；本批固定槽位预分配（见 §5.1 取舍）；预算/吞吐数字口径不同 |
| 反馈 | GPU feedback ring + 读回 `updateLastUsedFromGpu` 驱动驻留/淘汰 | TSL compute feedback pass（reset 清零 ring/计数 + finalize 后写 pageId+1）+ `webgpu.readBuffer` 异步回读 + CPU 参考兜底；ring 默认 ≤2048 | **思路一致、实现独立**；回读耗时与 ring 容量/帧频为本批自有口径 |
| DAG 驻留 | `DagResidencyState`：groupReady/ghost bypass/forceRefine 位图状态机，跳过 20–34% 中间祖先下载 | 页级父子 DAG + 选层页切最小必要集 + 可选父页闭包（粗 LOD 优先）+ `maxPages` 截断 + 根页 pinned；无 ghost bypass | **仅参考**：本批不做 ancestor bypass；页级图由簇/组元数据推导 |
| 指标口径 | VM 宣传 787 FPS（GPU 耗时换算）/ 池 36–56 MB 等为 VM 场景/硬件口径 | 本批全部为 Windows + headless Chrome 159 实测 wall-clock（`citadel_128`，1280×720，单次运行；rAF 帧时 p50 17.5 ms 对应 ~57 fps 渲染循环）；静态整包 `citadel_128` 解码 125.5 ms 在本机**快于**流式总收敛 550 ms（小资产无网络/解析优势，流式收益在显存预算与主线程零解码） | **不可比**：资产/格式/硬件/测量协议均不同；不得横向引用 VM 数字作为本批性能结论 |

## 10. 风险、已知限制与后续映射

| 风险/限制 | 影响 | 后续 |
|---|---|---|
| 本批浏览器验收资产仅 `citadel_128`（2.36 MiB）；10M+ `citadel_1024` 未在浏览器重跑 | 大资产收敛时间/预算占比为元数据推算与单测覆盖，非实测 | #1059 Phase B / #1063 大资产基准（小资产入 CI、大资产本地/独立 runner） |
| render arena 预分配 `capacitySlots × 最坏页解包` + 独立 payload arena | 8 MB 预算实际 GPU buffer ≈8.7 MB（2.13+6.26+0.30+0.01）；预算利用率低于理论最优 | Phase B：按页真实解包尺寸/4 KB 块共享 arena（参考 VM 思路重写）、payload arena 与 render arena 合并 |
| feedback ring 回读每帧同步映射耗时 ~40–50 ms；回读期间与统计回读共享队列 | 收敛迭代延迟、CPU 占用 | Phase B：降频/双缓冲/持久 mapped buffer/仅回读小窗口；`feedbackIntervalFrames` 可调 |
| ring 容量上限（2048）截断选中页 | 视锥内选中页 >2048 时缺页由 CPU 兜底需求补齐（`cpuFallback` 计数） | Phase B：按需扩大/多 ring 或页级聚合反馈 |
| 页池预算不足时持续 churn（2 MB 场景 481 次淘汰） | 低预算下带宽/CPU 浪费 | Phase B：准入控制/降级清晰提示（像 VM `canAccommodate`/cooldown） |
| 未做 ghost-ancestor bypass / 跨资产共享 / 多资产世界包 | 多模型场景缺省未覆盖 | #1059 Phase B / #1060 Phase B（WMT2/多资产） |
| 公网 Pages/预览站未部署本批示例与新 `.vgc` 产物；GitHub Pages 206 支持未实测 | 验收以本地 Vite dev/preview 中间件与独立 range server 为准；合并后需核对公开 URL 206 | #1064（站点托管/Range 支持核实）/#1063（预览链路） |
| GPU 装配文件 `VirtualMeshStreamingSetup.ts` Node 单测未覆盖（依赖真实 device/View） | 覆盖率靠浏览器验收兜底；重构需 e2e 回归 | #1065 Phase B mock device / #1063 e2e |
| 静态回退路径的 `.vgc` 整包（`?streaming=0`）仍在主线程同步解码 | 回退时大资产主线程卡顿（保留 M1 既有行为） | #1060 Phase B 编解码优化 / Worker 静态解码可选 |
| 依赖 Chrome/Edge WebGPU（`bgra8unorm-storage`、storage ≤8） | 无 WebGPU 环境仅回退提示/网格路径 | #1061 移动端兼容 / #1064 回退文档 |

**与 #1065 / #1061 / #1063 / #1064 衔接**：#1059 测试对象已按 [virtual-mesh-tests.md](./virtual-mesh-tests.md) 的约定放于 `packages/virtual-mesh/test/streaming*.spec.ts`，CI 自动纳入（无新 workflow）；#1065 Phase B 可继续补多资产/边缘 mock 与 `VirtualMeshStreamingSetup` 的 GPU 覆盖；#1061 共享 `VirtualMeshRuntime.ts`/`cull.ts`/`page-pool.ts` 时须保持流式 feedback pass 与页池接口（新增文件为主，修改点集中在 `VirtualMeshRuntime.ts` 的 `streaming` 分支与 `ensureUniforms`）；#1063 可复用 `scripts/virtual-mesh-streaming-demo.mjs` 的量化输出作为性能/视觉基线输入；#1064 需记录服务端 Range 要求与示例站点部署验收（GitHub Pages 206 实测）。

## 11. 许可与来源声明

- 本批新增代码/脚本/测试/文档/基准数据均为 feng3d 原创（MIT）；VGC1 容器/解码由 #1060 Phase A（`docs/virtual-mesh-codec.md`）提供，本批未修改 VGC1 格式契约（仅新增兼容的引导解析入口与消费端）。
- 未从 `webgpu-virtual-mesh`（VM 参考仓，commit `563e2b04`）复制代码；`streaming-manager`/`static-range-source`/`dag-residency`/`gpu-pool`/`shared-pool` 仅作架构思路参考（对照见 §9）；VGC1/rANS/VMZ8 解码复用本仓 `@feng3d/virtual-mesh` 既有实现（其中 `meshlet-decoder.ts` 为 Apache-2.0 复用文件，声明见 `THIRD_PARTY_NOTICES.md` 与 [virtual-mesh-compliance.md](./virtual-mesh-compliance.md)）。
- 示例资产 `citadel_128.vgm` 为 M1 既有入库预览资产（2,470,327 B，sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`）；`.vgc` 由确定性离线编码器/构建插件生成（1,265,377 B，sha256 `1841d6c9d971c89f57e3f98e5248b9e8facc1f54279a57514a697317f8dd9a8b`），大资产不入库。
- 截图/临时产物仅位于本机 `tmp/`（不提交仓库，AGENTS.md §18.2）；PR 正文/评论不包含本地绝对路径。
