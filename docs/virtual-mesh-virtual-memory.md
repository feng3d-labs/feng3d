# 虚拟几何 GPU 虚拟地址 / 多级页表设计（#1059 Phase F-B，2026-12-22）

> 状态：**Phase 1 已实现（2026-12-22）**；Phase 0 设计已随 PR #1114 合并 master `de629ec9`，Phase 1 纯逻辑/接口/单测见 PR #1115 已合并/master `eece23ea3`（后 #1116 merge `1feb7295`）下的 `packages/virtual-mesh/src/streaming/virtual-memory.ts` 与 `packages/virtual-mesh/test/virtualMemoryPhaseF.spec.ts`；Phase 2 GPU 集成待做。关联交付：PR #1112（#1059 Phase F-A 低延迟跨资产引导前缀桥接，已合并 master `059b896c`）；背景见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.7/§10、[virtual-mesh-world.md](./virtual-mesh-world.md) 与 [virtual-mesh-parity-render.md](./virtual-mesh-parity-render.md)。

## 1. 目标与边界（如实：WebGPU 无硬件虚拟内存）

- **目标**：为虚拟几何流式世界提供**软件管理的虚拟地址/多级页表规划层**，把逻辑页（世界资产/流/页）稳定映射到物理 4 KB 页池槽位；为后续 GPU 页表查表/间接寻址提供确定性数据结构、序列化布局与纯逻辑实现；支持稀疏 10M+ 资产地址、页映射/重映射/解映射与页表统计。
- **WebGPU 现实边界**：WebGPU 不暴露 GPU 硬件虚拟地址/页表，shader 不能任意解引用 GPU 指针；顶点/索引 fetch 需绑定具体 `GPUBuffer`/offset。因此本层的「虚拟内存」是**软件层**：
  - Phase 1（纯逻辑，PR #1115 已合并/master `eece23ea3`（后 #1116 merge `1feb7295`）最小实现）：CPU 侧多级页表 + 虚拟地址空间分配/翻译/页表序列化（4 KB 页、48-bit VA、4 级页表）；只做规划/映射/元数据，**不宣称 GPU 硬件 VA**。
  - Phase 2（后续实现）：GPU 页表缓冲（storage buffer，u32/u64 条目、256 B 对齐）+ TSL 查表辅助，用于**自定义数据/indirect/页表驱动查页**（如 visibility/indirect 参数、页目录、可见性缓冲到页索引的间接层）；不改变 WebGPU 绑定物理缓冲的硬件约束；实际收益需用微基准/浏览器证据量化后再决定是否替换现有共享 4 KB 页池路径。
  - 若实测软件查表收益不足/复杂度高，按如实结论保留为可选规划层（不强行切换默认渲染路径）。
- **非目标**：#1061 高阶画质继续暂缓；不改 ORM 默认（Cb-null 三选一待负责人）；不改 VWP1/贴图格式（与 #1060 VWP1 AVIF 直存实现 PR #1118 文件分离）；不改 #1112 已交付的跨资产桥接默认（仍 opt-in）；不 npm publish/不推 tag。

## 2. 虚拟地址空间与多级页表（接口设计，工厂函数化）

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

## 3. 最小实现与测试（Phase 1 已实现）

- **新增文件**（与 #1060/VWP1 文件不重叠）：`packages/virtual-mesh/src/streaming/virtual-memory.ts`、`packages/virtual-mesh/test/virtualMemoryPhaseF.spec.ts`；`src/index.ts` 导出 `./streaming/virtual-memory`；未修改 `world-streaming.ts`/`range-gap-planner.ts`/`vwp1-format.ts`（避免与 #1060/已合并代码冲突；Phase 2 才在独立集成点接入页池）。
- **Phase 1 单测（12 条，已通过）**：① 常量/选项与非法输入（maxTables/rootPhysicalPage/VA 对齐与范围/physicalPage/flags）；② 映射/翻译/walk（页内偏移忽略、4 级索引一致、未映射 null 与逐级 present=false）；③ 重复映射抛错 + `remapPage` 更新 physicalPage/flags/generation 与 PTE 位编码；④ 稀疏高地址/48-bit 边界与 unmap 不回收空表；⑤ 跨页表边界按需分配（相邻页+0；2 MiB/1 GiB/512 GiB 分别 +1/+2/+3 表）；⑥ `maxTables` 护栏与原子性；⑦ `serializeTablePages` 确定性/大小/8 B PTE little-endian 布局与未映射槽全 0；⑧ unmap 清零 PTE 与重新映射（保留页表、generation 重置）；⑨ `rootPhysicalPage` 仅校验/记录不分配物理页 + stats；⑩ `dispose` 幂等与释放后操作抛错；⑪ generation 24-bit 回绕（`nextGeneration` 0xfffffe→0xffffff→0 与 `encodePteMeta` bit8–31 同步回绕）；⑫ `src/index.ts` 导出 smoke（barrel 导入 `createVirtualAddressSpace` 并验证映射/翻译/序列化）。
- **Phase 2 候选（后续分支/commits）**：GPU 页表页缓冲布局/上传（`queue.writeBuffer`）、TSL 查表与可见性/indirect 微基准、与 `GPU/shared-gpu-page-pool.ts` 页槽映射集成、淘汰/feedback 同步与代际（generation）、空页表 `compact()` 回收；浏览器验收（headless Chrome 公网 Pages 证据）；量化：页表元数据字节/映射页数/查表耗时/帧时间/显存与现有页池路径对比。
- **文档/计数**：Phase 1 落地已同步 `docs/CI.md`、`docs/virtual-mesh-tests.md`、`docs/virtual-mesh-user-guide.md` 与 `docs/releases/virtual-mesh-changelog.md` 的合并后实测计数（PR #1115 已合并/master `eece23ea3`（后 #1116 merge `1feb7295`），以 vitest 本地与 exact-head CI 为准；不预写未核实数字）。

## 4. 架构影响、风险与缓解

- **收益不确定**：软件页表主要解决稀疏大世界逻辑地址/页元数据管理与 potential 间接查表；WebGPU 物理绑定限制意味着不能宣称「像硬件 GPU VA 一样任意解引用」。缓解：Phase 1 先交付纯逻辑+单测，Phase 2 用微基准/画面证据决定是否接入默认路径；不切换默认渲染路径前不影响现有 §9.6 Phase F 基线（78/78 浏览器验收，历史/基线口径；当前 Phase F-A §9.7 桥接仍 opt-in 默认关闭）。
- **页表元数据开销**：4 级 512 项、稀疏映射会增加中间页表页（每新 L2/L3 分支）；10M+ 资产若按页映射会产生大量叶页，需按世界/流划分 VA 子空间 + `maxTables` 限制 + 后续大页（64 KB/2 MB）策略评估。
- **与现有页池/淘汰/feedback 的交互**：VA 映射需与 `shared-gpu-page-pool.ts` 的 4 KB 槽位、LRU 淘汰、ghost bypass、feedback ring 同步；Phase 2 需明确 generation/version 防 stale PTE，淘汰时解映射/重映射顺序，取消/并发请求安全。
- **合并冲突风险**：不改 1060/VWP1 文件；Phase 1 只新增文件与各自文档；若后续需改 `world-streaming.ts`/页池，先 rebase 最新 master 并按合并后实测同步文档计数。
- **范围/时间**：Phase 1（设计+纯逻辑+单测+文档/CI）约 **0.5 天**；Phase 2（GPU 页表 buffer/TSL 查表/集成/浏览器证据/量化）约 **1.5–3 天**，是否替换默认路径取决于实测结果；合计 **2–4 天**（与任务拆分估计一致）。
- **依赖/决策**：ORM Cb-null 仍待负责人/维护者三选一，PR #1115 已合并/master `eece23ea3`（后 #1116 merge `1feb7295`）未碰该决策；#1061 继续暂缓；不 npm publish/不推 tag；不碰 Pi/手机 P40/系统/不打印密钥。

## 5. 评审问题闭环（Phase 1 首提交）

- **Q-1（remap/compact 接口）**：`remapPage(va, physicalPage, flags?)` 已在 Phase 1 实现并单测（要求已映射，更新物理页/权限并 `generation++`；未映射抛错）；空页表回收 `compact()` **明确留 Phase 2**（Phase 1 `unmapPage` 不回收空表、`tables` 不下降，避免引入回收/代际复杂度；接口暂不声明 `compact`，Phase 2 设计时再加并定回收策略）。
- **Q-2（rootPhysicalPage 语义/Phase 1 支持）**：`createVirtualAddressSpace({ rootPhysicalPage })` 在 Phase 1 仅校验（`0..2^32-1` 整数）并记录到 `stats().rootPhysicalPage`（默认 null），作为 Phase 2 GPU 根页表上传的预留钩子；Phase 1 不分配/不占用物理页，根表始终是逻辑表索引 0。
- **Q-3（PTE 8 B 定稿）**：已按 8 B little-endian 定稿并写入 §2 与实现：`u32 target + u32 meta`（valid/read/write/pinned/generation 位定义），页表页 512×8 B=4096 B，root 索引 0；单测覆盖位编码、确定性、对齐与未映射清零。
- **Q-4（bullet/文档格式）**：§2 代码块与列表间补空行，§3 中 Phase 2 候选与文档/计数拆为独立 bullet；API 语义、校验顺序、测试列表统一为 `- **项**：...` 顺序列表。
- **Q-5（78/78 基线口径）**：§4 中 78/78 已明确标注为 **§9.6 Phase F 基线（历史/基线口径）**，当前 Phase F-A §9.7 桥接仍为 opt-in 默认关闭，不把基线写成 Phase F-B 当前验收。
