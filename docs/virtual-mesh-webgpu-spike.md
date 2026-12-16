# @feng3d/webgpu 能力适配 spike（#1054）：动态 storage / indirect draw / indirect compute / 生命周期 / 单 submit

> 状态：**现行**（#1054 结论文档与约束清单，2026-12-16；spike 验证代码，非完整引擎集成；后续 #1055 运行时最小闭环按本文约束实施）。

- 关联 issue：[feng3d-labs/feng3d#1054](https://github.com/feng3d-labs/feng3d/issues/1054)（M1 milestone #10；M2 非目标映射 #1059 / #1060 / #1061 / #1062 / #1063 / #1064 / #1065）
- 分支：`feat/virtual-mesh-webgpu-spike`（基于 `origin/master` `4ddb05a3c234f8c50ef550ad77d35d74f108a8ef`）
- spike 代码位置：`packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/`（`index.html`、`index.ts`、`shaders.tsl.ts`、`verify-spike.mjs`）
- 单元测试：`packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts`（13 tests）+ VM 原文 WGSL 反射样本 `packages/webgpu/test/fixtures/vm/`
- 证据脚本：`verify-spike.mjs`（Node 22 + Playwright + 本机 Chrome headless）；报告与截图由该脚本一次生成
- 证据链接（**pin 到 `pr-screenshots` 具体 commit**，不使用会移动的分支名）：[`pr-screenshots @ 849502fc3fbe2c3d32c2726c88a5b34fbcc549c0 / 1054/`](https://github.com/feng3d-labs/feng3d/tree/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054)；raw 基准 `https://raw.githubusercontent.com/feng3d-labs/feng3d/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054/`（含 13 张 PNG、`console-log.txt`、`report.json`、`run.log`）
- 许可：本 spike 运行时示例/着色器为独立编写（仅借鉴思路、未复制 VM 代码）；测试仅复用 VM 原文 WGSL 两个文件作为反射对照样本，按 Apache-2.0 标注（见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 与 [`LICENSE-APACHE-2.0`](../LICENSE-APACHE-2.0)）

## 1. 目标

在 `@feng3d/webgpu` 既有「独占 device + 单一 `Submit`/单一 `submit` 入口 + 按需呈现」约束下，用最小可运行 spike 验证虚拟几何运行时所需四类能力（T1 动态 storage buffer ≤8、T2 `drawIndexedIndirect`、T3 `dispatchWorkgroupsIndirect`、T4 动态 indirect buffer 生命周期），并给出接入形态（T5）与可选能力（T6：`timestamp-query` / `mapAsync` 回读 / limits 透传）的结论、WebGPU 限制、最小改动点与对 #1055 的实现约束。

## 2. 范围与非目标

- **本 PR 范围**：
  - 新增 `packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/` 最小验证页面 + TSL 着色器 + 自动验证脚本；
  - 对 `@feng3d/webgpu` 做两处最小、向后兼容改动（见 §5）：`ComputeObject.workgroupsIndirect` 间接 compute dispatch；`WGPUTimestampQuery` 结果回写包 `noMutationCount`；
  - 新增 `@feng3d/webgpu` 单测（含 TSL 反射/布局、VM 原文 WGSL 反射、间接 dispatch、`getGPUDevice` 透传、timestamp mutation 回归）；
  - 新增本文档、`LICENSE-APACHE-2.0`、`THIRD_PARTY_NOTICES.md`、VM 反射样本 fixtures。
- **非目标（明确留到 M2）**：
  - 完整 compute pass 编排、Hi-Z 两阶段 / Visibility Buffer / 逐三角形剔除 → **#1061**；
  - GPU 页池、feedback ring、流式 Range / Worker / 页淘汰 → **#1059**；
  - 编码压缩（VGS1/WMT1/rANS）→ **#1060**；
  - 编辑器集成 → **#1062**；
  - 跨浏览器 / 跨 GPU / Android 矩阵、工程化与性能基准 → **#1063**；
  - 发布与正式文档 → **#1064**；
  - 完整单元测试与边缘情况覆盖 → **#1065**（M1 原型阶段允许暂不补齐，不阻塞 #1054 验收；本 PR 只保留满足 AC 的最小单测与可复现验证脚本）。
- 不做完整引擎集成（#1055 承接），不改 `feng3d` 核心渲染链。

## 3. 结论总表（T1–T6）

| 用例 | 验证内容 | 结论 | 关键证据（本次实测） | 最小改动点 / 约束 |
|---|---|---|---|---|
| T1 动态 storage buffer | group(0) 8 个 storage（bindings 1..8）+ group(1) 1 个 storage；反射自动布局；`bindGroup`/pipeline 缓存复用；`dataA` 16→64 u32 按需扩容 | **可行** | 单测：cull shader 反射 group0 = 1 uniform + 8 storage、group1 = 1 storage、layout 2 个 bind group；浏览器：cap16 `dataA[0..3]=[1,11,21,31]` → cap64 `[1,11,21,31]`/tail `[601,611,621,631]`；`buffer.created 13→14`、`bufferMemory 1452→1644 B`；5 帧缓存计数不变（`bindGroup=5`、`computePipeline=3`、`renderPipeline=1`） | 无需改 `@feng3d/webgpu`；约束：每 bind group ≤8 storage（WebGPU 1.0 Core 默认；本机 adapter 上限 16 仅作记录，原型按 8 设计）；`bindingResources` 传原始对象（见 §6 注意点） |
| T2 `drawIndexedIndirect` | compute 写 `drawArgs=[indexCount,instanceCount,firstIndex,baseVertex,firstInstance]`，render pass 用 `DrawIndexedIndirect`；`instanceCount` 12/4/0 变化 | **可行** | GPU 回读：`[6,12,0,0,0]` / `[6,4,0,0,0]` / `[6,0,0,0,0]`；画布亮点像素（隐藏 DOM caption 后）12→**80514**、4→**26838**、0→**0**；`firstInstance=0` | 复用现有 `DrawIndexedIndirect` + `runDraw`，无改动 |
| T3 `dispatchWorkgroupsIndirect` | compute 写 `dispatchArgs`，第二个 compute pass 用 `ComputeObject.workgroupsIndirect` 间接分发；跨 pass 读 group(1) 只读 storage | **需改动（已实现最小扩展）** | 新增 `DispatchIndirect` 数据接口 + `ComputeObject.workgroupsIndirect?` + `runComputeObject` 分支（`workgroups` 路径向后兼容，二者同时给出优先间接）；GPU 回读：12→dispatchArgs `[3,1,1]`、probeB `[5007..5018]`；4→`[1,1,1]`、probeB `[5007..5010]`；0→`[0,1,1]`、无 invocation；`probeB[12..15]=3735928559`（reset 哨兵） | 文件：`packages/webgpu/src/data/DispatchIndirect.ts`（新增）、`data/ComputeObject.ts`、`internal/runComputeObject.ts`、`index.ts`；单测：4 条（间接分发/offset/向后兼容/缺参报错） |
| T4 动态 indirect buffer 生命周期 | 单一 `Submit` / 单一 `CommandEncoder` 内 `reset → cull → indirectDispatch → render` 4 个 pass；每帧 reset 清空 `drawArgs`/`dispatchArgs`/`probeB` 与 `counters[0]`；连续运行 ≥300 帧 | **可行** | 连续段 **379 帧**（脚本分段 110+105+105 期间截图；页面累计 439 帧）；GPU `counters=[resetCounter=1, cumulative=439, frame+1=440, instanceCount=12]` 与期望完全一致；`drawArgs=[6,12,0,0,0]`、`dispatchArgs=[3,1,1]`、`probeB[0..11]=[5007..5018]`、`probeB[12..15]=3735928559`（无跨帧残留）；3 个关键帧亮点像素均 = 80514；rAF 帧间隔（headless 60Hz 环境参考，非性能口径）p50 17.8 ms / p95 18.5 ms | 无需改 `@feng3d/webgpu`；约束：间接参数 buffer 以 `BufferBinding.bufferView` 绑定且不提供 `value`、不写 `Buffer.data`/`writeBuffers`，避免被 pull 上传覆盖（见 T5） |
| T5 单 submit / 独占 device / 按需呈现 | 只调用 `new WebGPU().init()` 与 `webgpu.submit(submit)`；`Submit.version = getMutationCount()`（与 `View.submit` 同款）；静止 60 个 rAF 不提交；indirect buffer 不被 pull 覆盖 | **可行（需修一处 timestamp 反馈）** | 静止 60 rAF：`submits 439→439`（未增加）、`skipped +60`、`version 1315→1315`；`webgpu.device === device` 且 `submitCount===renderedFrames===439`；`drawArgs` GPU=`[6,12,0,0,0]`（初始 `Buffer.data=[0,0,0,0,0]`）、`binding.value=undefined`、`writeBuffers=undefined` → 未被 pull 覆盖；spike 源码无 `requestDevice` / `canvas webgpu context` / `queue.submit` 调用 | **发现并修复**：`WGPUTimestampQuery` 异步回写 `result` 会推高全局 mutation count，导致「提交→回读→脏标记→再提交」无限循环（改造前实测静止 60 rAF 仍提交 60 帧）；已包 `noMutationCount`（`packages/webgpu/src/caches/WGPUTimestampQuery.ts`）+ 回归单测 |
| T6 可选能力与透传 | `timestamp-query`（仅存在时请求）、`webgpu.readBuffer` 的 `mapAsync` 回读、`WebGPU.init(options, descriptor)` 的 requiredLimits/requiredFeatures 透传 | **可行（记录 2 个引擎行为）** | adapter `features` 含 `timestamp-query`；device `features` 含 `timestamp-query`；437 个样本，最后 GPU 耗时 0.036864 ms（GPU 耗时口径，仅 12 个四边形+简单 pass）；`webgpu.readBuffer(counters)` → `[1,439,440,12]`，耗时 3.2 ms；requested `{maxStorageBufferBindingSize: 536870912, maxBufferSize: 536870912}`，`getGPUDevice` 自动追加 `maxStorageBuffersPerShaderStage:16`，device.limits 与之一致 | 无需改 `getGPUDevice`；发现见 §5：① `WGPUCanvasContext` 无条件带 `STORAGE_BINDING`，显式 requiredFeatures 时需 `bgra8unorm-storage`；② 不传 requiredFeatures 默认请求全部 adapter features（记录现状，未改）；③ `readBuffer` 内部额外 `copy+queue.submit`，不改 `WebGPU.submitCount` |

## 4. 环境与复现（干净 clone）

### 4.1 环境（本次实测）

- 浏览器：Chrome `159.0.8154.60`（headless，`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist`；Playwright `1.62.0` 驱动系统 Chrome）
- OS：Windows 10（主机 feng-pc，RTX 3070）；`adapter.info`：`nvidia / ampere / (空) / (空)`；`adapter.features` 22 项（含 `timestamp-query`、`indirect-first-instance`、`bgra8unorm-storage`、`shader-f16`、`subgroups` 等）
- 分辨率 / DPR：canvas 视口/CSS 与 backing 均为 `760×450`（`canvas.width/height=760/450`），`devicePixelRatio=1`；截图视口 1500×1200（全页 PNG `1500×1756`）
  - 口径说明：`verify-spike.mjs` 对 `#webgpu` 元素截图实测为 `760×451`（比 `760×450` 多 1px：Playwright 元素边界取整，多出的 1 行是背景/边缘像素）；亮点像素统计按实际元素截图 `760×451` 计，`instanceCount=12/4/0` 的 80514/26838/0 对比与 T4 关键帧一致性不受这 1px 影响，图片元数据中的 canvas 尺寸按实际截图尺寸 `760×451` 记录
- adapter limits：`maxStorageBuffersPerShaderStage=16`、`maxStorageBufferBindingSize=2147483644`、`maxBufferSize=2147483648`
- 请求（与 VM 同口径 + 画布规避）：`requiredFeatures=['timestamp-query','bgra8unorm-storage']`、`requiredLimits={maxStorageBufferBindingSize:536870912, maxBufferSize:536870912}`（`getGPUDevice` 追加 `maxStorageBuffersPerShaderStage:16`）
- device limits：`maxStorageBuffersPerShaderStage=16`、`maxStorageBufferBindingSize=536870912`、`maxBufferSize=536870912`
- 未使用软件渲染（SwiftShader）；全部为 RTX 3070 WebGPU 真机

### 4.2 命令

```sh
# 1) 依赖（Node 22；本机使用 npmmirror 镜像）
npm ci

# 2) 启动 @feng3d/webgpu 示例 dev server
npm run dev --workspace webgpu-examples -- --host 127.0.0.1 --port 5173
# 页面：http://127.0.0.1:5173/src/webgpu/virtualMeshCapabilitySpike/index.html
# （也可 `cd packages/webgpu/examples && npm run dev`，端口以启动日志为准）

# 3) 自动验证 T1–T6 + 生成截图/报告（需要本机 Chrome；可用 CHROME_PATH 覆盖路径）
node packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/verify-spike.mjs \
  --url http://127.0.0.1:5173/src/webgpu/virtualMeshCapabilitySpike/index.html \
  --out ./spike-evidence

# 4) 单测（可选；M1 不阻塞）
npx vitest run packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts

# 5) 仓库既有门禁
npm run types:packages
npm run lint:ci
node scripts/check-docs-links.mjs
```

手动复现：打开页面后点击按钮 `Run T1–T6（自动验证）`，或分别点击 T1–T6 /「扩容 dataA 16→64」/「切换 静止/动画」/ `instances=12|4|0`；HUD 实时显示用例结论、GPU 回读值与 Diagnostics（console / page / validation error 计数）。也可在 DevTools Console 调用 `window.__spike.actions.runAll()` / `window.__spike.state()`。

### 4.3 本次门禁与验证结果

```text
命令：npx vitest run packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts   结果：13 passed / 0 failed（约 3.4 s）
命令：node packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/verify-spike.mjs  结果：pass=true（12 项断言全通过）
命令：npm run types:packages          结果：通过（24 个包 + webgpu-examples + feng3d-examples 全部 tsc 通过）
命令：npm run lint:ci                 结果：通过（0 error / 0 warning；含 prelint:ci 全部门禁）
浏览器 Console / WebGPU validation errors：0 console error / 0 page error / 0 validation error（Playwright 仅记录 2 条 Vite debug 与 2 条 powerPreference 忽略 warning）
```

其余文档/反射检查结果见 PR #1068 正文；内部报告由协调者归档（不在本仓库）。

### 4.4 证据链接（pin 到 `pr-screenshots @ 849502fc3fbe2c3d32c2726c88a5b34fbcc549c0`）

> 元数据：`Chrome 159.0.8154.60 / Windows 10 / NVIDIA RTX 3070 (adapter nvidia/ampere) / canvas 视口 760×450（元素截图实测 760×451，1px 取整差异）/ DPR=1 / 代码提交见 PR #1068 当前 head（证据采集后仅有文档/证据链接修正提交，未改 spike 行为）/ 页面 virtualMeshCapabilitySpike / headless WebGPU`。完整原始数据见 [`report.json`](https://raw.githubusercontent.com/feng3d-labs/feng3d/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054/report.json)、[`run.log`](https://raw.githubusercontent.com/feng3d-labs/feng3d/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054/run.log)、[`console-log.txt`](https://raw.githubusercontent.com/feng3d-labs/feng3d/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054/console-log.txt)；与 PR #1068 正文的链接使用同一 pin commit（若后续追加证据会更新 pin commit，旧链接仍指向本提交快照）。

| 图 | 内容 / caption 摘要 | pinned raw 链接 |
|---|---|---|
| 图 1 | 示例页总览 + HUD（T0/Live/T1–T6/Diagnostics 0 error；SPIKE 标注） | `https://raw.githubusercontent.com/feng3d-labs/feng3d/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054/1054-01-overview-hud.png` |
| 图 2 | T1 动态 storage（group0 8 + group1 1）与 16→64 扩容前后数值/缓存对比 | `https://raw.githubusercontent.com/feng3d-labs/feng3d/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054/1054-02-t1-storage-expansion.png` |
| 图 3 | T2/T3 `instanceCount=12` GPU 回读 + 画布 12 四边形（另有 4/0 补充图 `1054-03c` / `1054-03d`） | `https://raw.githubusercontent.com/feng3d-labs/feng3d/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054/1054-03-t2-t3-indirect-12.png` |
| 图 4 | T4 连续运行关键帧拼图（110/105/105 帧分段，亮点像素均 80514）+ HUD 日志/counters | `https://raw.githubusercontent.com/feng3d-labs/feng3d/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054/1054-04-t4-keyframes-composite.png` |
| 图 5 | T5/T6 + Diagnostics 0 error + T0 adapter/device limits/features 全页 | `https://raw.githubusercontent.com/feng3d-labs/feng3d/849502fc3fbe2c3d32c2726c88a5b34fbcc549c0/1054/1054-06-t5-t6-diagnostics-adapter.png` |

## 5. 对 `@feng3d/webgpu` 的最小改动点

| # | 文件 / 函数 | 改动 | 向后兼容 | 单测 | 说明 |
|---|---|---|---|---|---|
| 1 | `packages/webgpu/src/data/DispatchIndirect.ts`（新增） | `DispatchIndirect { __type__: 'DispatchIndirect'; buffer: Buffer; offset?: number }` | 新增导出，不影响既有类型 | 类型 + dispatch 路径 | 对齐 `DrawIndexedIndirect`/`DrawIndirect` 的数据形态 |
| 2 | `packages/webgpu/src/data/ComputeObject.ts` | 新增可选 `workgroupsIndirect?: DispatchIndirect`（JSDoc 标注优先于 `workgroups`） | 可选字段；原 `workgroups` 调用不变 | 是 | — |
| 3 | `packages/webgpu/src/internal/runComputeObject.ts` | 有 `workgroupsIndirect` 时取 `WGPUBuffer.getInstance(device, buffer).gpuBuffer` 并 `dispatchWorkgroupsIndirect(buffer, offset ?? 0)` 后返回；否则走原 `dispatchWorkgroups`（缺参错误信息更新） | 是 | 4 条：间接分发 / offset 透传 / 固定分发兼容 + 两者并存优先间接 / 缺参报错 | 与 `runDraw` 中 `DrawIndexedIndirect` 取 buffer 的方式一致 |
| 4 | `packages/webgpu/src/index.ts` | 导出 `./data/DispatchIndirect` | 是 | 索引导出 | — |
| 5 | `packages/webgpu/src/caches/WGPUTimestampQuery.ts` | `mapAsync` 回调写 `reactive(timestampQuery).result = { elapsedNs }` 包进 `noMutationCount(...)` | 是（只影响全局 mutation count，不改变 `result` 值/时序） | 回归测试：回写后 `getMutationCount()` 不增长 | **必要**：否则 `timestamp-query` 与 `Submit.version=getMutationCount()` 组合会在静止场景无限重提交（实测修前静止 60 rAF 仍提交 60 帧；修后 439→439） |

**发现但本 PR 未改（留给 #1055 / M2 的最小改动候选）**：

1. **`WGPUCanvasContext` 硬编码 `STORAGE_BINDING`**：`WGPUCanvasContext._onConfiguration` 给 canvas 配置的 usage 固定包含 `STORAGE_BINDING`（以及 `TEXTURE_BINDING`/`COPY_DST`）。在 BGRA8 canvas 上，只有设备启用了可选特性 `bgra8unorm-storage` 才合法；若调用方按 VM 口径只请求 `timestamp-query`（显式 `descriptor.requiredFeatures` 覆盖了默认「请求全部特性」），会得到 `Texture usage ... StorageBinding incompatible with BGRA8Unorm` 的 validation error（本 spike 首次实测复现）。本 spike 的规避是：适配器支持时把 `bgra8unorm-storage` 一并加入 requested features（不改核心）；**建议 #1055 的最小改动**：`WGPUCanvasContext` 画布 usage 仅保留 `RENDER_ATTACHMENT | COPY_SRC`（或按 format/feature 条件添加），不要求可选特性，保证 WebGPU 1.0 Core 可移植性。
2. **`getGPUDevice` 默认请求全部 adapter features**：`finalDescriptor.requiredFeatures = finalDescriptor.requiredFeatures || requiredFeatures.length > 0 ? requiredFeatures : features;` 因运算符优先级等价于 `(a || b) ? c : d`：不传 `requiredFeatures`（或传空数组）时反而请求全部 adapter features；传非空数组时才只请求过滤后的数组。且不支持的 requiredFeatures 会被剔除并 `console.error`（单测已覆盖）；另外 `getGPUDevice` 会在 adapter 上限 >8 时自动把 `requiredLimits.maxStorageBuffersPerShaderStage` 提到适配器上限（本机 16）。spike 使用显式 descriptor + 记录实际 final descriptor。
3. **`WGPUShaderReflect` 按模块汇总全部 entry point 绑定**：不按 `entryPoint` 过滤。实测 VM 原文 `cull_select.wgsl`（group0 = 8 storage + 1 uniform）反射正确；但 `hiz_build.wgsl` 的 storage texture 等支持正常；VM `virtual_mesh_scene.wgsl` 因 cull/render 两套绑定同处一个模块，模块级反射得到 group0 **16 个 storage**（>8），而逐 entry point 实际各自 ≤8。约束：#1055 每个 pipeline 使用**单入口着色器模块**（TSL 生成的 compute/vertex/fragment 天然分入口时应确保不把多个入口/多套绑定拼进同一 WGSL 模块），或后续给反射加 entryPoint 过滤。
4. **`webgpu.readBuffer` 的额外提交**：内部自建 `CommandEncoder` + `copyBufferToBuffer` + `queue.submit` + `mapAsync`（见 `WebGPU.ts:388-420`），不计入 `WebGPU.submitCount`，但会在呈现提交之外多一次 queue submit。本 spike 仅在断言/T6 显式回读时调用；#1055/M2 #1059 的 feedback ring 应把回读放在独立异步 staging 路径或显式接受额外提交，不要放进每帧呈现链。
5. **`bindingResources` 深层代理注意点**：`WGPUBindGroupEntry` 对提供的 `bindingResources[name]` 直接取原始对象；若把 `bindingResources` 整体做成 `reactive(...)` 代理，`bufferView`（TypedArray）会被代理，`WGPUBufferBinding` 访问 `.buffer` 时报 `incompatible receiver`。本 spike 保持 `bindingResources` 为原始对象，另建 `r_bindingResources = reactive(bindingResources)` 仅用于写入/依赖追踪（扩容替换 `dataA` binding 时通过代理赋值）。#1055 若按纯数据模型封装，建议在 `WGPUBufferBinding`/`WGPUBindGroupEntry` 内 `toRaw` 解包或按同样方式分离数据与代理。

## 6. WebGPU 限制与对 #1055 的实现约束清单

- **每 bind group ≤8 storage buffer**：T1 cull shader 的 group(0) 严格 8 个 storage（`dataA/drawArgs/dispatchArgs/counters/probeB/extraA/extraB/extraC`，bindings 1..8）+ `params` uniform(binding 0)；group(1) 1 个 storage（`group1Data` binding 0）。即使适配器上限为 16，原型按 WebGPU 1.0 Core 默认 8 设计。
- **`firstInstance = 0`**：T2 `drawArgs[4]` 固定写 0；单测/浏览器回读均验证为 `[..., 0]`。
- **100% WebGPU 1.0 Core**：除可选的 `timestamp-query` 探测与画布规避的 `bgra8unorm-storage` 外不使用实验特性；compute/render 均为 core API（`dispatchWorkgroupsIndirect` / `drawIndexedIndirect` 属 WebGPU 1.0）。
- **单 device / 单 submit / 按需呈现**：
  - 只通过 `new WebGPU().init(options, descriptor)` 获取唯一 device；
  - 每帧编码为 1 个 `Submit`（1 个 `CommandEncoder`，含 3 个 `ComputePass` + 1 个 `RenderPass`），只调用 `webgpu.submit(submit)`；
  - `Submit.version = getMutationCount()`，数据不变时 `WebGPU.submit` 跳过编码/提交（实测静止 60 rAF 零提交）；
  - `timestamp-query` 的结果回写不推高 mutation count（本 PR 已修）；其他 GPU 异步回写（M2 feedback）同样需包 `noMutationCount` 或走非响应式 telemetry，否则会破坏按需呈现。
- **间接参数生命周期**：
  - 每帧顺序：reset pass（清零 `drawArgs`/`dispatchArgs`/`counters[0]`，`probeB` 填哨兵）→ cull pass（写 `drawArgs`/`dispatchArgs`/计数/探针）→ indirectDispatch pass（`dispatchWorkgroupsIndirect(dispatchArgs)`）→ render pass（`drawIndexedIndirect(drawArgs)`）；同一 `Submit`/同一 `queue.submit` 内顺序执行；
  - `drawArgs`/`dispatchArgs` 用 `BufferBinding { bufferView }` 绑定（不提供 `value`），`Buffer` 也不排队 `writeBuffers`/不改 `data`，从而不被 `WGPUBufferBinding` 的 pull 上传路径覆盖；实测连续 379 帧后 GPU 回读始终为当前帧参数；
  - `DrawIndexedIndirect.buffer` 与 storage 绑定使用**同一个 `Buffer.getBuffer(arrayBuffer)` 数据对象**（`WGPUBuffer` 按对象身份缓存），确保 compute 写的 buffer 就是 render 读的 buffer。
- **间接参数的 buffer 尺寸**：`drawArgs` 5×u32 = 20 B；`dispatchArgs` 3×u32 = 12 B；WGPUBuffer usage 由 `WGPUBuffer.defaultGPUBufferUsage` 包含 `STORAGE|INDIRECT|COPY_DST|COPY_SRC`，直接满足。
- **反射/缓存**：每个 shader 只生成需要的 binding；反射得到的 layout 缓存复用；5 帧提交后 `bindGroup`/`computePipeline`/`renderPipeline`/`shaderModule`/`pipelineLayout` created 计数不再增长；扩容 `dataA` 通过替换 `BindingResources.dataA` 触发新 `WGPUBuffer`/bind group 创建并释放旧资源。
- **对 #1055 的推荐接入形态**：走引擎渲染链内（`View.passes` + `registerViewPassContributor` 产出 `ComputePass`/`RenderPass`）可行——本 spike 已验证 `Submit` 数据对象可由多个 pass 组合、compute→render 顺序正确、按需呈现与 `WebGPU.submit` 兼容；**不需要**旁路独立 canvas/device。与 VM 的连续 rAF/每帧自建 `GPUDevice`+`queue.submit` 的冲突取舍见 §7。

## 7. 与 webgpu-virtual-mesh 对照

VM 基线：`ericflo/webgpu-virtual-mesh`，commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（Apache-2.0，无 NOTICE）。本任务对比**能力与约束**，不对比性能数字（VM 787 FPS 为 AMD 8060S/RDNA 3.5/Vulkan RADV 1440×840 GPU 耗时换算，非 rAF；107.48M/253.2M 为场景有效三角形总数；几何池 36–56 MB）。

### 7.1 能力 / 限制对照表

| 能力项 | VM 用法（文件/机制） | feng3d 实现 / 最小改动 | 结果 | 证据 |
|---|---|---|---|---|
| 动态 storage buffer / ≤8 绑定 | `cull_select.wgsl` group(0) 8 storage + 1 uniform；`ARCHITECTURE.md` §4 声称 ≤8；`renderer.ts` 手写 bind group layout | TSL `storageBuffer()`（`group:0,binding:1..8` + `group:1,binding:0`）；`WGPUShaderReflect` 自动生成 layout | **可行** | 单测 cull 反射 group0 8 storage + layout 2 groups；浏览器 group0 8 绑定全部读写回读匹配；T1 图 |
| 动态扩容 | VM 用 4KB 粒度 GPU page arena（`gpu-pool.ts`/`shared-pool.ts`），页池预分配 | spike 直接替换 `BindingResources.dataA` 的 `bufferView`（16→64 u32，新 `ArrayBuffer`），`WGPUBuffer` 重建 + 旧管线缓存复用 | **可行（小规模）**；页池/淘汰留 M2 #1059 | back buffer.created 13→14、memory 1452→1644 B；cap64 数值匹配 |
| 反射兼容性 | VM 手写 `createBindGroupLayout`（无反射） | `wgsl_reflect` + `WGPUShaderReflect`：`var<storage, read_write>`、`array<Struct>`、`array<atomic<u32>>`、`texture_storage_2d<r32float, write>`、`texture_2d<u32>`、depth/sampled texture、uniform 均解析成功 | **可行（单入口模块）**；多入口模块注意 §5.3 | 单测 fixture `cull_select.wgsl`（group0 8 storage + 1 uniform、group1 1 texture）与 `hiz_build.wgsl`（4 个 r32float storage texture）反射断言 |
| `drawIndexedIndirect` | VM 用 `drawIndirect` 4 桶（`firstVertex=0/512/1024/1536`，`firstInstance=0`，`renderer.ts:1320/1389`） | `DrawIndexedIndirect`（`data/DrawIndexedIndirect.ts` + `runDraw.ts` 已有）；compute 写 `drawArgs`，`DrawIndexedIndirect.buffer` 同一 `Buffer` 对象 | **可行** | GPU 回读 12/4/0；画布亮点像素 80514/26838/0；图 3 |
| `dispatchWorkgroupsIndirect` | VM `renderer.ts:1351` / `scene-renderer.ts:3092,3229` 用 `dispatchWorkgroupsIndirect(buffer,0)` 做 Hi-Z 两阶段；无反射布局 | 新增 `DispatchIndirect` + `ComputeObject.workgroupsIndirect` + `runComputeObject` 分支（本 PR 最小改动）；TSL 单入口 compute shader | **需改动（已实现）** | 单测 4 条 + 浏览器 T3 12/4/0（`dispatchArgs [3,1,1]/[1,1,1]/[0,1,1]`、probeB 精确匹配）；图 3 |
| 动态 indirect buffer 生命周期 | VM 每帧自建 `GPUCommandEncoder`，pass 顺序 reset/cull/Hi-Z/三角形剔除/vis render，`controlBuffer` 常驻并每帧重置；`firstInstance=0`；单 `queue.submit` | 1 个 `Submit` = 1 `CommandEncoder` + 3 compute pass + 1 render pass；reset pass 清空参数/计数/探针；compute 写 buffer 同时作为 storage 绑定与 indirect draw/dispatch buffer（同一对象身份） | **可行** | 连续 379 帧；counters `[1,439,440,12]`；probeB 无残留；3 关键帧像素一致；图 4 |
| 动态 indirect buffer 不被 pull 覆盖 | VM 无 feng3d 式 pull 上传（手写 `writeBuffer` 时机） | `BufferBinding` 只给 `bufferView`（`value=undefined`），`Buffer` 无 `writeBuffers`；`WGPUBufferBinding.pull` 无值可写；GPU 回读为 compute 写入值而非初始 0 | **可行** | T5：`bindingValueUndefined=true`、`writeBuffers=undefined`、GPU `drawArgs=[6,12,0,0,0]` vs 初始 `[0,0,0,0,0]` |
| 单 device / 单 submit / 按需呈现 | VM 渲染器自建 `navigator.gpu.requestAdapter/requestDevice` + `canvas.getContext('webgpu')`，每帧 `queue.submit` + 连续 rAF | `new WebGPU().init()` 独占唯一 device；`Submit.version=getMutationCount()`；静止帧跳过编码/提交；spike 内无 requestDevice/getContext/queue.submit 调用 | **可行**；`timestamp-query` 需 `noMutationCount` 修复（本 PR） | 静止 60 rAF：submits 439→439、skipped +60；单测 timestamp 回归 |
| limits / 特性透传 | VM `renderer.ts:256-272`：`requiredFeatures=[可选 timestamp-query]`；`requiredLimits={maxStorageBufferBindingSize:min(adapter,512MB), maxBufferSize:min(adapter,512MB)}` | `WebGPU.init(options, descriptor)` 透传 `requiredLimits`/`requiredFeatures`；`getGPUDevice` 剔除不支持 requiredFeatures 并 `console.error`，自动追加 `maxStorageBuffersPerShaderStage=adapter`；显式 requiredFeatures 时需加 `bgra8unorm-storage`（画布硬编码 STORAGE_BINDING 的规避） | **可行（需规避画布特性）** | T6 报告：requested/final/device limits 对照；单测 getGPUDevice 2 条 |
| `timestamp-query` | VM 可选请求；pass timestampWrites（`renderer.ts`） | `TimestampQuery` + `RenderPassDescriptor.timestampQuery`；仅 adapter 支持时请求；结果 437 samples，0.037 ms GPU 耗时 | **可行（修复结果回写污染 mutation）** | T6/HUD；图 5 |
| `mapAsync` 回读 | VM `feedback.ts` / `gpu-pool.ts` 用 `mapAsync` 回读（12 Worker/异步） | `webgpu.readBuffer(typedArray)`：内部建临时 `MAP_READ` buffer + copy + 单独 queue.submit + `mapAsync`；不改 `WebGPU.submitCount`（实测 3.2 ms 回读 counters） | **可行（注意额外提交）**；feedback ring 留 M2 #1059 | T6：`countersRead=[1,439,440,12]`、3.2 ms |

### 7.2 口径差异与 M1/M2 边界

- 本任务只验证能力/约束，不比较 FPS / 三角形量 / 显存池；`lastGpuMs=0.037 ms` 是 12 个四边形 + 极简 pass 的 GPU timestamp，**不是**性能指标，也不与 VM 787 FPS 对比。
- M1 已做对比：单入口 vs 多入口反射、≤8 storage 布局、indirect draw/dispatch 参数布局（5×u32 `firstInstance=0`；3×u32 workgroup counts）、连续 300+ 帧生命周期、单 submit/按需呈现、timestamp/mapAsync/limits 口径。
- 留到 M2（映射 #1059/#1061/#1063）：Hi-Z 两阶段间接 dispatch 性能与开销、feedback ring 异步回读延迟与单 submit 对齐、GPU 页池预算/占用、跨浏览器/跨 GPU/Android 矩阵与性能基准、完整单元测试与边缘覆盖（#1065）。

## 8. 许可合规

- **复用范围**：仅 `packages/webgpu/test/fixtures/vm/cull_select.wgsl` 与 `hiz_build.wgsl` 两个 VM 原文 WGSL 文件（仅前置修改声明头，正文未改）用于 wgsl_reflect 反射对照测试；未复制 VM 的 TypeScript 渲染器/页池/池化代码。
- **思路借鉴（未复制代码）**：spike 页面、TSL 着色器、`DispatchIndirect`/`runComputeObject` 修改、验证脚本均为独立编写；借鉴点已写在 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)。
- **许可证副本**：仓库根 [`LICENSE-APACHE-2.0`](../LICENSE-APACHE-2.0) 与 VM 原 `LICENSE` 逐字节一致（11,357 B，SHA-256 `C71D239DF91726FC519C6EB72D318EC65820627232B2F796219E87DCF35D0AB4`）。
- **修改声明**：两个 fixture 文件头均有「修改自 webgpu-virtual-mesh（Apache-2.0，…commit 563e2b04…）；由 feng3d 贡献者于 2026-12-16 修改」注释；`THIRD_PARTY_NOTICES.md` 记录来源 URL、commit、署名（ericflo/webgpu-virtual-mesh 贡献者）、无 NOTICE 事实、使用范围、修改日期。
- **商标检查**：新增代码/文档/fixture 中受保护引擎/产品商标字样 0 命中（可重复检查：`node scripts/check-license-compliance.mjs`，已挂 `prelint:ci`；输出见 PR 正文）；统一称「虚拟几何 / micro-LOD / cluster DAG」。
- 未引入 CC0 模型/贴图素材（无素材 credits 需求）。
- **#1057 审计与归属**：完整的许可合规结论、逐文件归属映射与复检步骤见 [`docs/virtual-mesh-compliance.md`](./virtual-mesh-compliance.md)。

## 9. 风险、已知限制与遗留（映射 M2）

1. **`WGPUCanvasContext` 画布 usage 硬编码 `STORAGE_BINDING`**：依赖可选 `bgra8unorm-storage`；本 spike 以请求该特性规避，未改核心。若目标环境/浏览器不支持该特性（WebGPU 1.0 Core 可移植性风险），显式 descriptor 路径会失败。→ 建议 #1055 做最小修复（画布只保留 `RENDER_ATTACHMENT|COPY_SRC`）；跨平台验证归 **#1063**。
2. **`WGPUShaderReflect` 不按 entryPoint 过滤**：多入口/多套绑定同模块时可能超过 8 storage；#1055 需按单入口模块组织，或在 M2 扩展反射。完整边缘测试 → **#1065**。
3. **`webgpu.readBuffer` 额外 queue submit**：本 spike 只做显式断言回读；feedback ring 的异步回读调度/合并（VM 3 槽 ring）→ **#1059**。
4. **`bindingResources` 不能整体传 reactive 代理**：spike 用原始对象 + 独立 reactive 代理写；#1055 建议在 `WGPUBufferBinding` 内 `toRaw` 解包或明确文档化约定。→ **#1065** 可补单测。
5. **`getGPUDevice` 默认请求全部 adapter features / 不支持的 requiredFeatures 只 `console.error`**：原型按显式 descriptor 使用并记录；是否收紧默认行为留 M2 讨论（#1063）。
6. **本 spike 仅验证 12 个四边形 / 单资产静态绘制**：不涉及真实虚拟几何解码、页池、Hi-Z 两阶段、TSL 材质/阴影；离线资产与运行时闭环分别由 #1053/#1055/#1056 承接。
7. **单元测试/边缘情况**：本 PR 仅覆盖 AC 必需的最小单测（13 条）与浏览器自动验证；完整单元测试/边缘情况/跨 GPU/CI 资产基准按验收规范 §3.4 留 **#1065 / #1063**，不阻塞 #1054 验收。
8. **性能数字**：未做性能基准；T4 的 rAF 帧间隔 p50 17.8 ms / p95 18.5 ms 仅说明 headless 60Hz 下连续 300+ 帧稳定提交，不作为引擎性能结论。

## 10. 验收步骤（摘要；完整步骤与证据链接见 PR 正文）

1. 干净 clone 本分支 `feat/virtual-mesh-webgpu-spike`，`npm ci`（Node 22）。
2. `npm run dev --workspace webgpu-examples -- --host 127.0.0.1 --port 5173`，打开 `http://127.0.0.1:5173/src/webgpu/virtualMeshCapabilitySpike/index.html`。
3. 页面自动开始动画（每帧一个 `Submit`）；观察 HUD T0 显示 adapter/device limits/features，Diagnostics 显示 `0 error`。
4. 点击 `Run T1–T6（自动验证）`，或运行 `verify-spike.mjs`；期望 T1–T6 徽标全部 `PASS`：
   - T1：`group0 storage=8`、`group1 storage=1`、cap16→64 扩容成功、缓存稳定、数值匹配；
   - T2/T3：`instances=12/4/0` 时 GPU `drawArgs`/`dispatchArgs`/`probeB` 与期望一致，画布四边形数量随 `instanceCount` 变化（12>4>0）；
   - T4：连续 ≥300 帧后 `counters=[1,N,N+1,12]`、`probeB` 无残留、`drawArgs` 当前帧正确；
   - T5：切换静止后 60 rAF 无新增提交、`version` 不变；`binding.value=undefined`/`writeBuffers=undefined`；
   - T6：`timestamp-query` 有样本（若适配器支持）、`webgpu.readBuffer` 回读成功、limits 透传一致；
   - Console 无 error、WebGPU validation 0 error。
5. 门禁：`npm run types:packages`、`npm run lint:ci`、`node scripts/check-docs-links.mjs`；可选 `npx vitest run packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts`。
