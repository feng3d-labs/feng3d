# 虚拟几何 GPU 虚拟地址 / 多级页表设计（#1059 Phase F-B，2026-12-22）

> 状态：**Phase 1 + Phase 2 均已实现（2026-12-22）**。Phase 0 设计已随 PR #1114 合并 master `de629ec9`；Phase 1 纯逻辑/接口/单测已随 PR #1115 合并 master `eece23ea3`（后 #1116 merge `1feb7295`）；Phase 2（GPU 页表 storage buffer/TSL 查表/共享页池桥接/浏览器证据与量化）在独立分支 `feat/virtual-mesh-1059-virtual-memory-phase2`（基于 master `b7c88fda`）实现，**显式 opt-in（`WorldDemo ?vm=1`），默认流式渲染路径不变**。关联交付：PR #1112（#1059 Phase F-A 低延迟跨资产引导前缀桥接，已合并 master `059b896c`）；背景见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.7/§9.8/§10、[virtual-mesh-world.md](./virtual-mesh-world.md) 与 [virtual-mesh-parity-render.md](./virtual-mesh-parity-render.md)。证据 pinned：`pr-screenshots@1af4543/1059h/`（report.json / vm-off.png / vm-on.png；完整 40 位 SHA 与字节/SHA 列表见 PR 正文与 `1059h/manifest.json`）。

## 1. 目标与边界（如实：WebGPU 无硬件虚拟内存）

- **目标**：为虚拟几何流式世界提供**软件管理的虚拟地址/多级页表规划层**，把逻辑页（世界资产/流/页）稳定映射到物理 4 KB 页池槽位；为后续 GPU 页表查表/间接寻址提供确定性数据结构、序列化布局与纯逻辑实现；支持稀疏 10M+ 资产地址、页映射/重映射/解映射与页表统计。
- **WebGPU 现实边界**：WebGPU 不暴露 GPU 硬件虚拟地址/页表，shader 不能任意解引用 GPU 指针；顶点/索引 fetch 需绑定具体 `GPUBuffer`/offset。因此本层的「虚拟内存」是**软件层**：
  - Phase 1（纯逻辑，PR #1115 已合并/master `eece23ea3`（后 #1116 merge `1feb7295`））：CPU 侧多级页表 + 虚拟地址空间分配/翻译/页表序列化（4 KB 页、48-bit VA、4 级页表）；只做规划/映射/元数据，**不宣称 GPU 硬件 VA**。
  - Phase 2（本分支已实现，opt-in，默认关闭）：GPU 页表存储缓冲（`array<u32>` storage buffer，与 Phase 1 的 8 B PTE/4 KB 页表页布局逐字节一致，256 B 对齐）+ TSL 查表 compute 着色器 + 与 `shared-gpu-page-pool.ts` 的页槽/LRU 淘汰/ghost bypass/feedback ring/generation 桥接；用于**自定义元数据/查表/页表驱动查页**（如页目录、可见性/indirect 参数间接层），**不改变 WebGPU 绑定物理缓冲的硬件约束**；实测收益不足/风险高，因此**未替换**现有共享 4 KB 页池默认路径（见 §6：收益结论与回滚）。
  - 若实测软件查表收益不足/复杂度高，按如实结论保留为可选规划层（不强行切换默认渲染路径）——本 Phase 2 实测结论即如此：GPU 查表 microbench 相对 CPU translate 有约 2× 单查询吞吐优势，但完整流式渲染路径引入额外 256 KiB 元数据缓冲与每页表页写入，未直接拉动帧时间/画质，且 WebGPU 物理绑定约束未解除，故保持 opt-in 规划/间接层，等待真实页表驱动查页（visibility/indirect 页目录）场景再评估默认化。
- **非目标**：#1061 高阶画质继续暂缓；不改 ORM 默认（Cb-null 三选一待负责人）；不改 VWP1/贴图格式（与 #1060 VWP1 AVIF 直存实现 PR #1118 文件分离）；不改 #1112 已交付的跨资产桥接默认（仍 opt-in）；不 npm publish/不推 tag。

## 2. 虚拟地址空间与多级页表（Phase 1 接口设计，工厂函数化）

遵循 AGENTS §3：不用 class、不用 `this`/`_` 私有字段，使用 `createXxx` 工厂闭包返回对象字面量；纯数据结构为 readonly。

- **VA/页大小**：VA 48-bit（`0..2^48-1`），页大小 `4096`（12-bit offset），VPN 36-bit 拆 4 级 × 9-bit（每级 512 项，L0 根 → L1 → L2 → L3 叶）。稀疏 48-bit 空间可映射 10M+ 资产与多流，无需连续物理缓冲。
- **PTE 语义（逻辑层）**：叶条目 `{ valid, read, write, pinned, physicalPage, generation }`；中间条目仅 `{ valid, childIndex }` 逻辑指针。物理页来自现有 4 KB 页池/新页池分配器，VA 层只保存映射，不拥有物理内存。
- **PTE 8 B 定稿布局（serializeTablePages，little-endian）**：每个页表页为 `512 × 8 B = 4096 B`（4 KB，根表索引 0，按分配顺序追加）；每个 PTE 8 B = `u32 target`（叶表=physicalPage；中间表=子页表索引）+ `u32 meta`（bit0 valid、bit1 read、bit2 write、bit3 pinned、bit4–7 保留 0、bit8–31 generation 24-bit）。空/未映射条目 8 B 全 0。
- **纯数据类型**（Phase 1 定稿，实现见 `packages/virtual-mesh/src/streaming/virtual-memory.ts`）：

  ```ts
  export const VM_PAGE_SIZE = 4096;
  export const VM_PAGE_SHIFT = 12;
  export const VM_VA_BITS = 48;
  export const VM_LEVELS = 4;
  export const VM_ENTRIES_PER_TABLE = 512;
  export interface VmMapFlags { readonly read?: boolean; readonly write?: boolean; readonly pinned?: boolean; }
  export interface VmMapping { readonly va: number; readonly physicalPage: number; readonly flags: VmMapFlags; }
  export interface VmWalkLevel { readonly level: number; readonly tableIndex: number; readonly entryIndex: number; readonly present: boolean; }
  export interface VmWalkResult { readonly va: number; readonly vpn: number; readonly offset: number; readonly physicalPage: number | null; readonly levels: readonly VmWalkLevel[]; }
  export interface VmStats { readonly tables: number; readonly leafMappings: number; readonly mappedPages: number; readonly intermediateTables: number; readonly maxTables: number; readonly rootPhysicalPage: number | null; }
  export interface VirtualAddressSpace {
      mapPage(va: number, physicalPage: number, flags?: VmMapFlags): void;
      remapPage(va: number, physicalPage: number, flags?: VmMapFlags): void;
      unmapPage(va: number): boolean;
      translate(va: number): number | null;
      walk(va: number): VmWalkResult;
      serializeTablePages(): Uint8Array;
      stats(): VmStats;
      dispose(): void;
  }
  export function createVirtualAddressSpace(options?: { maxTables?: number; rootPhysicalPage?: number }): VirtualAddressSpace;
  ```

- **核心 API 语义（Phase 1 定稿）**：
  - `mapPage`：VA 4 KB 对齐、48-bit 内整数、physicalPage `0..2^32-1` 整数；flags 缺省 `read=true/write=true/pinned=false`、非布尔值抛错；重复映射抛错；新表按需分配且先预检 `maxTables`（超限原子抛错，不产生部分映射/部分新表）。
  - `remapPage`（Q-1 已纳入 Phase 1）：要求 VA 已映射，更新 physicalPage/flags 并 `generation++`（24-bit 回绕）；未映射抛错。
  - `unmapPage`：清叶条目并返回是否存在；**Phase 1 不回收空页表**（`stats().tables` 不变，`compact()` 明确留 Phase 2）。
  - `translate`：接受 48-bit 内任意 VA（页内偏移忽略），返回 physicalPage 或 null（未映射/缺中间表）；`walk` 返回 4 级逐级结果（缺失中间表时该级 `present=false`，其后 `tableIndex=-1`）。
  - `serializeTablePages`：输出确定性的 `tables × 4096 B` 页表页字节（8 B/PTE little-endian，见上）；Phase 2 再映射到 GPU storage buffer。
  - `stats`：`{ tables, leafMappings, mappedPages, intermediateTables, maxTables, rootPhysicalPage }`（`intermediateTables = tables - 1`、`leafMappings = mappedPages`；Phase 1 不回收空表）。
  - `dispose`：幂等释放；释放后除再次 `dispose()` 外，其余操作抛 `VirtualAddressSpace 已释放`。
  - `rootPhysicalPage`（Q-2）：可选，校验 `0..2^32-1` 整数并记录于 `stats().rootPhysicalPage`（未设置 null），预留给 Phase 2 GPU 根表上传；**Phase 1 不分配/不占用物理页**。
- **容量/护栏**：默认 `maxTables`（如 4096 页表页 = 16 MiB 元数据预算，可按世界规模配置）防页表爆炸；超限抛错并记录统计；`dispose()` 清闭包状态、幂等。

## 3. Phase 2a：GPU 页表存储缓冲布局/上传与 TSL 查表（实现）

> 文件：`packages/virtual-mesh/src/GPU/virtual-page-table.ts`、`packages/virtual-mesh/src/GPU/virtual-page-table-lookup.ts`、`packages/virtual-mesh/src/shaders/tsl/virtualMemory.ts`；`src/index.ts` 与 `src/shaders/tsl/index.ts` 导出（全部新增文件，**未修改 Phase 1 `virtual-memory.ts` 与其既有测试**）。

- **GPU 布局（与 Phase 1 逐字节一致，不引入第二套 PTE 编码）**：
  - `VM_GPU_PTE_BYTES=8`（`VM_GPU_PTE_WORDS=2`：`u32 target` + `u32 meta`）；
  - `VM_GPU_TABLE_PAGE_BYTES=4096`（`VM_GPU_TABLE_PAGE_WORDS=1024`：每页 512 PTE × 2 词）；
  - `VM_GPU_ALIGN_BYTES=256`（4096 B 页表页天然是 16× 256 B 对齐）；根表索引 0 位于缓冲偏移 0；
  - 缓冲容量 = `maxTables × 4096 B`（默认 `VM_GPU_DEFAULT_MAX_TABLES=64` → 256 KiB 元数据，可配置）；构造时校验 `maxTables>=1` 整数、容量 256 B 对齐、真实 device 时 `capacityBytes ≤ device.limits.maxStorageBufferBindingSize`（超限抛明确错误，不创建半成品缓冲）。
  - 通过 `@feng3d/webgpu` 的 `Buffer`/`WGPUBuffer` 创建/持有真实 GPUBuffer（默认 usage 含 STORAGE/COPY_SRC/COPY_DST），计入 `getGPUDeviceStats().bufferMemory`；`dispose()` 释放 holder 并 `flushDeferredReleases`，幂等。
- **上传/增量同步（`sync()`）**：
  - 把 `space.serializeTablePages()` 与“上次已同步的 GPU 等价镜像”逐页表页 diff，只对变化页表页调用 `device.queue.writeBuffer(raw, tableIndex*4096, src.buffer, src.byteOffset, 4096)`；首次同步为全量（写入当前已分配页表页），页表收缩时（为未来 `compact` 预留）会写 0；返回 `{ full, tables, dirtyTables, bytesWritten, writes, capacityBytes }`。
  - 无 GPU device 时回退 CPU 镜像（`mode='cpu'`、`fallbackReason='no-device'`、`buffer=null`、`gpuBufferBytes=0`），映射/同步/查表/回读语义完整可用；`readGpuBytes()` 有 device+webgpu 时走 `webgpu.readBuffer` 真实回读，否则返回 CPU 镜像拷贝。
- **CPU 查表纯函数与镜像**：`lookup(va)` 解码上次同步后的镜像（与 shader 同路径：48-bit VA 拆 4 级 9-bit、PTE valid 位、中间 target `< maxTables` 越界检查），返回 `{ status: 0=unmapped/1=valid/2=out-of-bounds, physicalPage, meta, generation, read/write/pinned, tableIndex, outOfBounds }`；导出 `decodeGpuPageTableLookup(words, maxTables, va)` 供宿主校验/单测；未同步前镜像全 0 → unmapped（可测试 stale 镜像）。
- **TSL 查表着色器（`buildVmPageTableLookupShader`）**：
  - 单源 TSL → WGSL compute（默认 `@workgroup_size(64)`；每线程 1 查询）：`vmPageTable`(group0 binding0, read `array<u32>`)、`vmLookupRequests`(binding1, 每查询 `vaLo/vaHi` 2×u32)、`vmLookupResults`(binding2, 每查询 `[physicalPage, meta, status, leafTableIndex]` 4×u32)、`vmPageTableLookupUniforms`(binding3, `params=(queryCount, maxTables, 0, 0)`)；仅 3 storage + 1 uniform（≤8），4 级展开且每级在解引用前检查 `tableIndex < maxTables`、中间 target `< maxTables`。
  - 结果与 `decodeGpuPageTableLookup` 逐字段一致：`status=0/1/2`（unmapped/valid/out-of-bounds）、valid 时 `physicalPage/meta/generation/leafTableIndex`，无效时结果页表索引写 `0xffffffff`。
  - 宿主运行器 `runGpuPageTableLookup({ device, pageTableBuffer, maxTables, vas, repeats, cpuLookup? })`：打包请求、创建 compute pipeline/bind group、预热 1 次、`repeats` 次 dispatch 计时、`copyBufferToBuffer + mapAsync` 回读、收集 `getCompilationInfo` 错误/警告，并销毁临时缓冲（不销毁传入页表缓冲）；支持 `packGpuLookupRequests`/`decodeGpuLookupResultAt` 纯函数单测。

## 4. Phase 2b：与 `shared-gpu-page-pool.ts` 页槽/LRU/ghost/feedback/generation 桥接（opt-in）

> 文件：`packages/virtual-mesh/src/GPU/virtual-memory-pool.ts`；接线：`streaming-controller.ts` 新增可选 `onFeedbackApplied/onGhostBypass` 回调（默认不调用、不改变既有行为）；`VirtualMeshStreamingOptions.virtualMemory`（显式 opt-in，缺省不启用）；`VirtualMeshStreamingSetup.ts` 在 opt-in 时把共享页池 `onUpload/onEvict` 与控制器 `feedback/ghost` 事件接入桥接；`VirtualMeshWorldDemo.ts` 新增 `?vm=1`（默认关闭）与 `window.__vmWorld` 验收入口。

- **页槽映射**：`createVirtualMemoryPoolBridge({ sharedPool, device?, webgpu?, maxTables?, maxPhysicalPages?=4096, vaBase?=0, autoUpload?=true })`：
  - 每个驻留逻辑页 `ownerId#pageId` 分配稳定 48-bit VA（4 KB 对齐，顺序分配/重装复用）与 4 KB 逻辑物理页槽号 `physicalPage ∈ [0, maxPhysicalPages)`；`resolvePhysicalPage(physicalPage)` 返回该逻辑页在共享页池的 `SharedGpuPageLayout`（pos/normal/indices/payload 块偏移），桥接**不拥有/不复制**共享页池显存块；实际显存仍由 `shared-gpu-page-pool.ts` 统一缓冲管理。
  - `onPageInstalled`：共享池安装成功后 `mapPage(va, physicalPage, {read,write,pinned})`、登记布局并 `sync()`（PTE 增量上传）；幂等重入只刷新布局/flags/触达帧。
  - `onPageEvicted`：共享池 LRU/手动淘汰后 `unmapPage(va)` 清 PTE（valid=0）、回收物理页槽、`mappingEpoch++` 并 `sync()`；同 VA 重装重新 `mapPage`（Phase 1 语义 generation 从 0 起；`mappingEpoch` 递增用于外部缓存判 stale）。
  - `remapPage`：已映射页换布局/刷新 flags 时调用 `pageTable.remapPage` → PTE generation++（24-bit 回绕）并 `sync()`。
  - `reconcile()`：以共享页池 `residentPagesOf`/`getLayout` 为权威源修复漏挂载/漏淘汰/布局漂移（返回 `added/removed/mismatches/poolResident/bridgeMapped`），并同步页表。
  - **feedback ring**：控制器在 `pool.applyFeedback` 后回调 `onFeedbackApplied` → 桥接 `onFeedback(ownerId, applied, frame)` 累计 `feedbackTouches/Hits/Misses/ResidentMatched/ResidentUnmapped` 并刷新驻留映射 `lastTouchFrame`（用于 LRU 口径对齐，不额外改页池 LRU 决策）。
  - **ghost bypass**：控制器 `computeGhostAncestorBypass` 后回调 `onGhostBypass` → 桥接累计 `ghostBypassEvents/AncestorsSkipped/BypassedPages`，并检查被旁路 `ghostAncestors` 是否意外已有映射（`ghostAncestorsMapped`，正常为 0）；ghost 页本身不产生 VA/PTE 映射。
  - **generation/stale**：`isStale(ownerId,pageId,{physicalPage,mappingEpoch,generation?})` 按 `unmapped/physical-page/mapping-epoch/generation` 判定缓存过期；`verifyCpuLookup()` 校验全部映射（含页内偏移 VA+0x123）与 VA 未映射样本的 CPU 镜像一致性。
  - **不支持/越界回退**：无 GPU device → 页表 CPU 镜像（`mode='cpu'`、`fallbackActive=true`、`fallbackReason='no-device'`）；页表页上限（`page-table-limit`）、物理页槽上限（`physical-page-limit`）、48-bit VA 耗尽（`va-space-exhausted`）时不抛错打断渲染路径，回收已分配资源、递增 `errors/mappingRejects` 并置 `fallbackActive=true`；失败页不产生部分映射；`verifyGpuLookup` 无 GPU 时返回 `{ok:false, reason:'no-gpu-device'}`；释放后桥接方法安全 no-op（页池晚于桥接 dispose 触发 onEvict 也不抛错）。
  - **opt-in 默认不变**：`VirtualMeshStreamingSetup` 仅在 `options.virtualMemory` 提供时创建映射/回调；`WorldDemo` 仅在 `?vm=1` 时创建桥接（`maxTables=64`、`maxPhysicalPages=4096`），默认 `?streaming=1`（及无 `vm=1`）路径与 Phase F 基线一致；传入 `virtualMemory` 但缺 `sharedGpuPool`/不同页池实例时抛明确错误。

## 5. Phase 2 测试（本分支，2 文件 / 19 条新增 + 验收脚本回归 3 条）

- **Phase 2a 单测** `packages/virtual-mesh/test/virtualMemoryGpuPhaseF.spec.ts` **10 条**：① 布局常量/选项/缓冲上限/无设备 CPU 回退与 `readGpuBytes` 范围校验；② fake GPUDevice 真实缓冲创建/首同步全量/增量只写变化页表页/释放销毁与 GPU 回读；③ PTE 8 B 布局与 Phase 1 `serializeTablePages`/`walk` 一致；④ `decodeGpuPageTableLookup` 与 Phase 1 `translate/walk` 一致（稀疏高地址/48-bit/页内偏移/未映射/flags/generation/损坏页表越界/词缓冲不足/maxTables 非法）；⑤ generation 更新/stale 镜像/sync 前后/重新映射重置；⑥ `maxTables` 原子护栏；⑦ TSL 查表着色器确定性/绑定数（3 storage+1 uniform ≤8）/4 级展开/越界保护/WGSL 反射/参数化 workgroupSize；⑧ 请求打包/结果解码语义（valid/unmapped/out-of-bounds）；⑨ `runGpuPageTableLookup` 宿主全链路（fake compute 模拟 shader：打包/预热/重复 dispatch/回读/计时/编译错误路径/输入校验）；⑩ `src/index.ts` 导出 smoke。
- **Phase 2b 单测** `packages/virtual-mesh/test/virtualMemoryPoolPhaseF.spec.ts` **9 条**：① 选项校验/无设备 CPU 回退/VA→物理页槽→共享页池布局映射/安装与淘汰/CPU 查表；② 共享页池 64 KiB 预算 LRU 压力下 7 页安装触发淘汰，映射集合始终等于驻留集合、物理页槽复用、页表同步次数与淘汰对账；③ reconcile 漂移修复（漏挂载/漏淘汰/布局不一致/重装复用 VA 与 epoch）；④ feedback ring 触达/命中/缺页统计与 ghost bypass 不产生映射/`ghostAncestorsMapped` 不一致暴露；⑤ remap 的 PTE generation++/mappingEpoch/isStale 四类原因/未映射 remap 拒绝/重装 generation 重置；⑥ `autoUpload=false` 手动 sync/无 GPU `verifyGpuLookup` 显式回退/页表上限优雅降级；⑦ 物理页槽上限/VA 48-bit 耗尽优雅降级 + fake GPUDevice 页表缓冲生命周期 + 真实 `verifyGpuLookup` 全链路（fake compute 模拟 shader）与篡改 GPU 页表缓冲检出 mirror/lookup 不一致；⑧ 控制器反馈/ghost 钩子接线（真实 `createVirtualMeshStreamingController` pump：feedback ring → `onFeedbackApplied`、ghost DAG 缺失祖先 → `onGhostBypass`，桥接统计命中）；⑨ `src/index.ts` 导出 smoke。
- **回归**：`packages/virtual-mesh` 全量 **60 文件（56 passed + 4 skipped 基准）/ 439 passed + 4 skipped（443）**（较 Phase F 基线 +2 文件 +19 条）；`scripts/test/virtualMemoryPhase2Verify.spec.ts` **3 条**验收脚本回归（无错误通过；`requestFailed` 非空必须使 `zeroErrors` 与独立 `zeroRequestFailures` 检查同时失败；console/page/validation 错误仍使 `zeroErrors` 失败）；`virtual-mesh` 覆盖率实测 行 **85.3** / 语句 **83.6** / 分支 **76.5** / 函数 **89.1**，文件 **83/88**；本地全量（排除无关 `gateExitCodesRoster.spec.ts`）**502 文件（498 passed + 4 skipped）/ 5,306 passed + 5 skipped（5,311）**，含该 spec 为 **503 文件（499 passed + 4 skipped）/ 5,331 passed + 5 skipped（5,336）**；覆盖率地板/一致性检查通过（全局 70.7/62.2/64.4/71.7；CI 以 exact-head Linux 日志为准；本地 `check-coverage-inflation` 出现既有 `packages/ui/src/text/TextMetrics.ts` 受 worker 分布的偶发虚高提示，与本次虚拟几何改动无关，待 CI 复核）。
- **浏览器/headless 证据与量化（Chrome headless + 真实 WebGPU，`scripts/verify-virtual-mesh-virtual-memory-phase2.mjs`）**：
  - 场景：默认世界包 `world_demo.vwp1`（3 资产 / 4 VTC1 贴图 / 3 实例 / 3 runtime），`WorldDemo ?streaming=1&bc=1`（baseline，现有共享 GPU 4 KB 页池）对比 `?streaming=1&bc=1&vm=1`（Phase 2 桥接），同相机（default 视角、autoRotate=false、HUD 隐藏），同机同 headless 浏览器；最终 clean head（`gitHead`/`workingTreeDirty=false`，采集时 `git status --porcelain --untracked-files=all` 为空）采集，**43/43 checks PASS**（含 `zeroRequestFailures` 独立失败请求检查；最终精确值以 pinned `report.json` 为准）。
  - **画面**：两用例 0 console/page/validation/requestFailed 错误；`#webgpu` 截图 1440×840 非背景 14.6%，两用例 PNG 字节完全一致（sha256 `c357f8a922e8bb0f9f3b1e8766bf7d97b6461f29b68abaad89c42c42724007cb`，297,471 B）→ 逐像素差异 **0 / 1,209,600**（mean/p95/max=0），证明默认渲染路径未被强制替换、无画面回归。
  - **GPU bytes/元数据**：`getDeviceBufferStats().bufferMemory` off **27,754,972 B** → on **28,017,116 B**，差值 **262,144 B** 精确等于页表缓冲容量（`maxTables=64 × 4096 B`）；共享页池 `gpuBufferBytes` 两用例均 **8,383,488 B**（未额外复制页池显存）；页表实际使用 **4 表 = 16,384 B**（root+L1+L2+L3，5 个映射页）、同步 5 次/写 8 页表页/32,768 B，映射页 **5** = 页池驻留页 **5**（3 owners），物理页槽在用 5/峰值 5，reconcile 漂移 0，桥接 `errors=0`。
  - **查表正确性**：CPU 镜像校验 `checked=11, valid=10, unmapped=1, mismatches=0`；真实 GPU compute 查表（TSL WGSL）`gpuMirror` 回读 262,144 B 与 CPU 序列化 **0 mismatch**、`lookup` 8 查询（6 valid/2 unmapped/0 OOB）**0 mismatch**、generation 检查 5 页 **0 mismatch**、shader 编译 0 error/0 warning；越界（中间 PTE target ≥ maxTables / 词缓冲不足 / VA 非 48-bit）由单测覆盖（GPU 合法页表路径正常不产生 OOB）。
  - **查表耗时（同 VA 集合 16,384 查询 × 4 repeats，实机 headless WebGPU）**：多次本机采集范围：GPU compute `gpuComputeMs≈2.5–4.5`（约 **35–75 ns/query**）+ 回读 `1.5–5.0 ms`；CPU `translate≈5.0–11.0 ms`（约 **90–170 ns/query**）→ 该批量下 GPU 计算查表吞吐约为 CPU translate 的 **约 1.2–4.0×**（含回读的 GPU 总耗时约 3.5–10.0 ms，与 CPU 5.0–11.0 ms 同量级，部分采集低于 CPU；逐次精确值以 pinned report 为准）。**口径限制**：单机 NVIDIA Ampere（`adapterInfo` 仅 `nvidia / ampere /  / `，具体型号未由 report 采集）/Chrome headless 采集、非跨 GPU 矩阵；GPU 侧计时为 4 次 dispatch 总耗时均值化，含提交/队列延迟；不代表端到端渲染必然提速。
  - **帧时间（收敛后稳态 120 帧 requestRender，rAF 间隔）**：多次采集 off p50 **16.4–17.0 ms** / p95 **16.5–20.0 ms**，on p50 **16.4–17.0 ms** / p95 **16.5–20.0 ms**（阈值：on p95 ≤ off p95×1.5+4 ms）；加载/收敛期采样样本数随收敛轮次/网络波动（多次采集 off 40–198 帧 / on 59–88 帧，p95 随之变化），**不算同口径比例判据**，逐次值见 pinned report。
  - **workerJobs / 主线程阻塞**：世界流式 `workerJobs=4`、共享解码池 `totalJobs=4`，贴图 mip `workerJobs=4`、decode `workerJobs=0`（`bc=1` 直传通道不 RGBA8 解码）；`mainThreadBlockMs` 全 0（`worldStreamingMainThreadDecodeMs=0`、`textureMipMainThreadBlockMs=0`、`textureDecodeMainThreadBlockMs=0`）。
  - **释放**：`dispose()` 后 `virtualMemory.disposed=true`、`pageTable.disposed=true`、共享页池 `residentPages=0/owners=0/usedBytes=13,312 B`（仅哑页块），无新增 console/page/validation error。
  - **证据 pinned**：`pr-screenshots@1af4543/1059h/` — [report.json](https://raw.githubusercontent.com/feng3d-labs/feng3d/1af4543/1059h/report.json)、[vm-off.png](https://raw.githubusercontent.com/feng3d-labs/feng3d/1af4543/1059h/vm-off.png)、[vm-on.png](https://raw.githubusercontent.com/feng3d-labs/feng3d/1af4543/1059h/vm-on.png)、`README.md`、`manifest.json`；仓库稳定摘要 [docs/benchmarks/1059h-virtual-memory-phase2-summary.json](./benchmarks/1059h-virtual-memory-phase2-summary.json)；本地截图仅写 `tmp/vm-phase2-browser/`（不入库）。
  - **复现命令**（仓库根，干净树，真实 Chrome headless）：
    ```sh
    npm ci
    node scripts/verify-virtual-mesh-virtual-memory-phase2.mjs --out tmp/vm-phase2-browser --port 3057
    npx vitest run packages/virtual-mesh
    ```
    合并后公开验收页：<https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html?streaming=1&bc=1&vm=1>（`?vm=1` 为 opt-in；PR 阶段 Pages 仅构建不部署，合并后由 Pages 流程部署）。

## 6. 收益结论、限制与回滚

- **收益结论（如实）**：
  - **有收益的层面**：① 逻辑层把稀疏 48-bit 世界页地址稳定映射到共享 4 KB 页池槽位（5 映射页 → 4 个页表页 16 KiB 实际元数据，固定 256 KiB 预算），支持 remap/generation/stale 判定/淘汰/重装/reconcile/ghost/feedback 全链路；② GPU 侧真实 storage buffer 查表在 16,384×4 批量下约 35–75 ns/query，CPU translate 约 90–170 ns/query，GPU 查表快约 1.2–4.0×（逐次精确值见 pinned report）；③ TSL 单源 shader 可在 WebGPU 1.0 Core 编译运行、0 mismatch、0 error；④ 作为自定义数据/间接层（页目录、visibility/indirect 参数、可见性缓冲→页索引）已有可复用基础设施。
  - **不足以替换默认路径的原因**：① 现有共享页池直接以 `geom.vertBase/indexBaseWord` 块偏移寻址，本身已是零额外查表的确定性映射；② Phase 2 引入固定 256 KiB 页表缓冲 + 每页安装/淘汰的页表写入（本场景 5 sync/8 页表页/32 KiB）与 CPU 桥接开销，稳态帧时间 p50/p95 未见改善（多次采集 off p50 16.4–17.0/p95 16.5–20.0 ms、on p50 16.4–17.0/p95 16.5–20.0 ms，差异在噪声范围）；③ WebGPU 物理绑定约束未解除（shader 仍只能用 storage buffer 查表得到物理页槽后再寻址），无法宣称硬件 VA；④ 本场景仅 5 个驻留页，未出现淘汰/重装压力，收益主要体现在大规模稀疏地址/间接页目录场景，需后续真实页表驱动查表场景再评估默认化。**因此本 Phase 2 保持显式 opt-in（`?vm=1`），默认流式渲染路径不替换**。
- **限制/剩余**：
  - 空页表 `compact()` 回收仍未实现（避免修改 Phase 1 既有语义；`unmapPage` 保留空页表，GPU `sync` 已预留页表收缩写 0 路径，后续可加 `compact()` 并同步容量/表格数）；物理页槽 `maxPhysicalPages=4096`（16 MiB 4 KB 页槽口径）与 `maxTables=64`（256 KiB）是预算护栏，大世界需调参/按 VA 子空间划分；`virtualPageTableBytes` 为固定容量占用（未按需增长）。
  - 物理页槽为逻辑槽号 + 布局侧表映射，不是硬件物理地址；GPU 查表输出 `physicalPage` 仍需宿主/着色器侧表或页描述符表二次解析；本 Phase 2 未把渲染着色器改为经页表间接取顶点/索引（不改变现有默认渲染路径）。
  - 浏览器证据为单机 Chrome 159 headless / NVIDIA Ampere（`adapterInfo` 仅 `nvidia / ampere /  / `，具体型号未由 report 采集）采集，非跨 GPU/移动端矩阵；GPU 查表 microbench 为单一批量（16,384×4），含单机抖动；加载期 rAF 采样非同口径比例判据；`?vm=1` 下仅 5 个驻留页（0 淘汰），淘汰/重装/generation/stale/reconcile 主要由单元测试（含 fake compute 与 LRU 压力）覆盖。
  - `generation` 在实时世界路径未触发 remap（install 后 generation=0），generation++/24-bit 回绕/stale 判定由单测覆盖；`mappingEpoch` 在淘汰/重装/remap 递增。
  - 未见 `mainThreadBlockMs`/`workerJobs` 回归（全 0 / 4+4）；未 npm publish/未推 tag/未改许可；未改 ORM/AVIF/VWP1/PR #1120 TSL 文件。
- **回滚**：Phase 2 全部为**新增文件 + 可选 opt-in 接线**：① 不传 `VirtualMeshStreamingOptions.virtualMemory` / WorldDemo 不加 `?vm=1` 即完全走原共享页池路径；② 如需彻底回滚，回退本分支提交（删除 `GPU/virtual-page-table*.ts`、`GPU/virtual-memory-pool.ts`、`shaders/tsl/virtualMemory.ts`、两个新 spec 与验证脚本，并移除 `streaming-controller` 两个可选回调、`VirtualMeshStreamingSetup`/`data/VirtualMeshStreaming`/`VirtualMeshWorldDemo` 的 opt-in 接线即可；Phase 1 `virtual-memory.ts` 与其测试未改动）；③ 运行期异常降级由 `fallbackActive/fallbackReason/errors` 暴露且不抛错打断渲染路径。
- **合并后 Pages 验收**：合并后打开 <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html?streaming=1&bc=1&vm=1> 与不带 `vm=1` 的基线页，确认 0 error/画面一致；PR 阶段无部署预览，以 headless pinned 证据为准（PR 页构建校验 + 合并后线上复验）。

## 7. 评审问题闭环（Phase 1 首提交 + Phase 2 设计决策）

- **Q-1（remap/compact 接口）**：`remapPage(va, physicalPage, flags?)` Phase 1 已实现并单测（要求已映射，更新物理页/权限并 `generation++`；未映射抛错）；空页表回收 `compact()` **仍留后续**（Phase 1 `unmapPage` 不回收空表；Phase 2 未修改 Phase 1 语义，GPU `sync` 预留页表收缩写 0 路径，待后续 `compact()` 实现后直接受益）。
- **Q-2（rootPhysicalPage 语义/Phase 1 支持）**：`createVirtualAddressSpace({ rootPhysicalPage })` 仅校验/记录于 `stats().rootPhysicalPage`（默认 null），Phase 1/2 均不分配物理页；Phase 2 GPU 根表始终是缓冲内表索引 0（偏移 0），`rootPhysicalPage` 保留为后续把根表放入页池槽位的钩子。
- **Q-3（PTE 8 B 定稿）**：Phase 2 GPU 表示**完全复用** Phase 1 8 B little-endian PTE 布局（`u32 target + u32 meta`，512×8=4096 B 页表页，1024 u32 词/页；valid/read/write/pinned/generation 位不变）；单测逐位/逐字节对齐与 `decodeGpuPageTableLookup` 越界/未映射一致。
- **Q-4（bullet/文档格式）**：保持 `- **项**：...` 顺序列表与代码块空行；Phase 2 文档区分「实现数据（可复核）」与「本机单次采集（逐次精确值见 pinned report）」。
- **Q-5（78/78 基线口径）**：78/78 仍是 **§9.6 Phase F 基线（历史/基线口径）**；Phase F-A §9.7 桥接与 Phase F-B Phase 2 均 opt-in 默认关闭，不把历史基线写成当前默认验收。
- **Phase 2 设计决策（P-1..P-5）**：
  - **P-1（GPU PTE 布局）**：不新增第二套 PTE 编码，直接 `array<u32>` 映射 Phase 1 序列化字节（2 词/PTE，1024 词/页），降低双份维护与不一致风险；页表缓冲容量固定 `maxTables×4096`（256 KiB 默认），设备上限超限构造即抛错。
  - **P-2（查表着色器）**：TSL 单源 4 级展开 + 每级 `tableIndex < maxTables`/中间 target 越界检查 + valid bit 检查；输出 4 词 `[physicalPage, meta, status, leafTableIndex]`，与 CPU `decodeGpuPageTableLookup` 同语义；真实 GPU 回读/查表/编译零错误，越界由单测合成损坏页表覆盖。
  - **P-3（与现有页池集成）**：新增 `GPU/virtual-memory-pool.ts` 桥接（opt-in）而非改 `shared-gpu-page-pool.ts` 默认路径：以共享页池 `onUpload/onEvict` 事件 + 控制器 `onFeedbackApplied/onGhostBypass` 可选回调驱动；物理页槽为逻辑槽号并映射到共享页池布局；`reconcile()` 以页池 resident 集合为权威；默认不启用。
  - **P-4（generation/stale/回滚）**：PTE generation 复用 Phase 1 remap 语义；桥接 `mappingEpoch` 在安装/淘汰/重映射递增，`isStale` 按 4 类原因判定；上限溢出/无设备/VA 耗尽均优雅降级并记录 `fallbackActive/fallbackReason/errors`，不打断默认渲染路径。
  - **P-5（是否替换默认）**：按实测收益决定——保留 opt-in（见 §6）；默认路径不替换，PR 不自动合并/不发布/不推 tag/不改许可/不碰 ORM/AVIF/#1120。
