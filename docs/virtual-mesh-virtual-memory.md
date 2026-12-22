# 虚拟几何 GPU 虚拟地址 / 多级页表设计（#1059 Phase F-B 草案，2026-12-22）

> 状态：**设计草案（Phase 0，2026-12-22）**；本文件是 `feat/virtual-mesh-1059-virtual-memory` 分支的设计/接口/分阶段实现口径。关联交付：PR #1112（#1059 Phase F-A 低延迟跨资产引导前缀桥接，已合并 master `059b896c`）；背景见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.7/§10、[virtual-mesh-world.md](./virtual-mesh-world.md) 与 [virtual-mesh-parity-render.md](./virtual-mesh-parity-render.md)。

## 1. 目标与边界（如实：WebGPU 无硬件虚拟内存）

- **目标**：为虚拟几何流式世界提供**软件管理的虚拟地址/多级页表规划层**，把逻辑页（世界资产/流/页）稳定映射到物理 4 KB 页池槽位；为后续 GPU 页表查表/间接寻址提供确定性数据结构、序列化布局与纯逻辑实现；支持稀疏 10M+ 资产地址、页映射/重映射/解映射与页表统计。
- **WebGPU 现实边界**：WebGPU 不暴露 GPU 硬件虚拟地址/页表，shader 不能任意解引用 GPU 指针；顶点/索引 fetch 需绑定具体 `GPUBuffer`/offset。因此本层的「虚拟内存」是**软件层**：
  - Phase 1（纯逻辑，本分支最小实现）：CPU 侧多级页表 + 虚拟地址空间分配/翻译/页表序列化（4 KB 页、48-bit VA、4 级页表）；只做规划/映射/元数据，**不宣称 GPU 硬件 VA**。
  - Phase 2（后续实现）：GPU 页表缓冲（storage buffer，u32/u64 条目、256 B 对齐）+ TSL 查表辅助，用于**自定义数据/indirect/页表驱动查页**（如 visibility/indirect 参数、页目录、可见性缓冲到页索引的间接层）；不改变 WebGPU 绑定物理缓冲的硬件约束；实际收益需用微基准/浏览器证据量化后再决定是否替换现有共享 4 KB 页池路径。
  - 若实测软件查表收益不足/复杂度高，按如实结论保留为可选规划层（不强行切换默认渲染路径）。
- **非目标**：#1061 高阶画质继续暂缓；不改 ORM 默认（Cb-null 三选一待负责人）；不改 VWP1/贴图格式（与 `feat/virtual-mesh-1060-avif-vwp1` 文件分离）；不改 #1112 已交付的跨资产桥接默认（仍 opt-in）；不 npm publish/不推 tag。

## 2. 虚拟地址空间与多级页表（接口设计，工厂函数化）

遵循 AGENTS §3：不用 class、不用 `this`/`_` 私有字段，使用 `createXxx` 工厂闭包返回对象字面量；纯数据结构为 readonly。

- **VA/页大小**：VA 48-bit（`0..2^48-1`），页大小 `4096`（12-bit offset），VPN 36-bit 拆 4 级 × 9-bit（每级 512 项，L0 根 → L1 → L2 → L3 叶）。稀疏 48-bit 空间可映射 10M+ 资产与多流，无需连续物理缓冲。
- **PTE 语义（逻辑层）**：叶条目 `{ valid, read, write, pinned, physicalPage, generation }`；中间条目仅 `{ valid, childIndex }` 逻辑指针。物理页来自现有 4 KB 页池/新页池分配器，VA 层只保存映射，不拥有物理内存。
- **纯数据类型**（草案，最终以代码为准）：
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
  export interface VmStats { readonly tables: number; readonly leafMappings: number; readonly mappedPages: number; readonly intermediateTables: number; readonly maxTables: number; }
  export interface VirtualAddressSpace { mapPage(va: number, physicalPage: number, flags?: VmMapFlags): void; unmapPage(va: number): boolean; translate(va: number): number | null; walk(va: number): VmWalkResult; serializeTablePages(): Uint8Array; stats(): VmStats; dispose(): void; }
  export function createVirtualAddressSpace(options?: { maxTables?: number; rootPhysicalPage?: number }): VirtualAddressSpace;
  ```
- **核心 API 语义**：`mapPage` 要求 VA 4 KB 对齐、VA 在 48-bit 内、physicalPage 非负整数；重复映射抛错（可显式 `remap` 或先 `unmapPage`）；`translate(va)` 返回 physicalPage 或 null（未映射/缺中间表）；`walk(va)` 返回逐级索引与命中结果（调试/测试）；`unmapPage(va)` 清叶条目并可按策略回收空中间表（Phase 1 先不回收，统计可观察；后续加 `compact()`）；`serializeTablePages()` 输出确定性的 4 KB 对齐页表页字节（每项 8 B 或 4 B；Phase 1 定义逻辑格式，Phase 2 映射到 GPU storage buffer）；`stats()` 返回 tables/mappedPages 等。
- **容量/护栏**：默认 `maxTables`（如 4096 页表页 = 16 MiB 元数据预算，可按世界规模配置）防页表爆炸；超限抛错并记录统计；`dispose()` 清闭包状态、幂等。

## 3. 最小实现与测试计划（本分支 Phase 1）

- **新增文件**（与 1060 分支文件不重叠）：`packages/virtual-mesh/src/streaming/virtual-memory.ts`、`packages/virtual-mesh/test/virtualMemoryPhaseF.spec.ts`；不修改 `world-streaming.ts`/`range-gap-planner.ts`/`vwp1-format.ts`（避免与 #1060/已合并代码冲突；Phase 2 才在独立集成点接入页池）。
- **Phase 1 单测（预计 8–10 条）**：4 KB/48-bit 边界与非法输入（未对齐、越界、负物理页、重复映射）；单页映射→`translate`→`walk` 逐级一致；稀疏高地址（10M+ 资产级 VA）映射/解映射；多页/跨页表边界（L1/L2/L3 索引边界）；共享页表前缀的页表数量统计与 `maxTables` 超限；flags/pinned 保存与解映射语义；`serializeTablePages()` 确定性/长度/对齐；`dispose()` 幂等与之后行为；`stats()` 与实际映射数一致。
- **Phase 2 候选（后续分支/commits）**：GPU 页表页缓冲布局/上传（`queue.writeBuffer`）、TSL 查表与可见性/indirect 微基准、与 `GPU/shared-gpu-page-pool.ts` 页槽映射集成、淘汰/feedback 同步与代际（generation）；浏览器验收（headless Chrome 公网 Pages 证据）；量化：页表元数据字节/映射页数/查表耗时/帧时间/显存与与现有页池路径对比。- **文档/计数**：实现落地时同步 `docs/virtual-mesh-streaming.md` §9.7/§10、`tests.md`、`user-guide.md`、`CI.md` 与 changelog 的合并后实测计数（以合并树实际 vitest/CI 为准，不预写未核实数字）。

## 4. 架构影响、风险与缓解

- **收益不确定**：软件页表主要解决稀疏大世界逻辑地址/页元数据管理与 potential 间接查表；WebGPU 物理绑定限制意味着不能宣称「像硬件 GPU VA 一样任意解引用」。缓解：Phase 1 先交付纯逻辑+单测，Phase 2 用微基准/画面证据决定是否接入默认路径；不切换默认渲染路径前不影响现有 78/78 流式验收。
- **页表元数据开销**：4 级 512 项、稀疏映射会增加中间页表页（每新 L2/L3 分支）；10M+ 资产若按页映射会产生大量叶页，需按世界/流划分 VA 子空间 + `maxTables` 限制 + 后续大页（64 KB/2 MB）策略评估。
- **与现有页池/淘汰/feedback 的交互**：VA 映射需与 `shared-gpu-page-pool.ts` 的 4 KB 槽位、LRU 淘汰、ghost bypass、feedback ring 同步；Phase 2 需明确 generation/version 防 stale PTE，淘汰时解映射/重映射顺序，取消/并发请求安全。
- **合并冲突风险**：不改 1060 分支文件；Phase 1 只新增文件与各自文档；若后续需改 `world-streaming.ts`/页池，先 rebase 最新 master 并按合并后实测同步文档计数。
- **范围/时间**：Phase 1（设计+纯逻辑+单测+文档/CI）约 **0.5 天**；Phase 2（GPU 页表 buffer/TSL 查表/集成/浏览器证据/量化）约 **1.5–3 天**，是否替换默认路径取决于实测结果；合计 **2–4 天**（与任务拆分估计一致）。
- **依赖/决策**：ORM Cb-null 仍待负责人/维护者三选一，本分支不碰；#1061 继续暂缓；不 npm publish/不推 tag；不碰 Pi/手机 P40/系统/不打印密钥。
